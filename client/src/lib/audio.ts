/**
 * Browser microphone, speech-activity monitoring, and rolling window capture
 * for continuous ambient listening on iOS Safari & Chrome.
 *
 * Zero dependencies: uses `MediaRecorder`, `AudioContext` / `webkitAudioContext`,
 * and `Permissions` directly, creating a fresh `MediaRecorder` per rolling
 * window so every audio blob carries valid container headers without tearing
 * down the underlying `MediaStream`.
 */

const PREFERRED_MIMES = [
  "audio/mp4",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
];

const DEFAULT_SAMPLE_MS = 150;
const DEFAULT_RMS_THRESHOLD = 0.015;
const DEFAULT_MIN_ACTIVE_FRAMES = 3;
const SPEECH_AUDIO_BITS_PER_SECOND = 20_000;

/** Post-`MediaRecorder.stop()` safety timeout so hung mobile recorders never stall ambient loops. */
export const RECORDER_STOP_WATCHDOG_MS = 3_000;

/** Mount-time `NotAllowedError` faster than this when Permissions API is
 *  unavailable is treated as an immediate autoplay/gesture policy rejection
 *  rather than a human dismissing a system permission sheet. */
export const GESTURE_REJECT_THRESHOLD_MS = 350;

export type MicPermissionState = "granted" | "prompt" | "denied" | "unknown";
export type MicErrorKind = "unsupported" | "gesture-required" | "denied" | "transient";

export interface WindowSpeechActivity {
  measured: boolean;
  hasSpeech: boolean;
  activeFrames: number;
  peakRms: number;
}

export interface SpeechMonitorOptions {
  sampleMs?: number;
  rmsThreshold?: number;
  minActiveFrames?: number;
}

export interface SpeechMonitor {
  resume(): void;
  consumeWindowActivity(): WindowSpeechActivity;
  close(): void;
}

export interface RecordedAudio {
  blob: Blob;
  blobSize: number;
  mimeType: string;
  durationMs: number;
}

export interface ActiveWindowRecording {
  promise: Promise<RecordedAudio | null>;
  cancel: () => void;
}

type AudioContextConstructor = typeof AudioContext;

function getAudioContextCtor(): AudioContextConstructor | null {
  const g = globalThis as unknown as {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  return g.AudioContext ?? g.webkitAudioContext ?? null;
}

/** Picks the best supported `MediaRecorder` MIME type for this browser. */
export function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  for (const mime of PREFERRED_MIMES) {
    try {
      if (MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      // Ignore browsers that throw on unsupported codec strings.
    }
  }
  return "";
}

/** Converts an audio `Blob` into raw base64 (without a `data:` prefix). */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Couldn't read the recorded audio."));
    reader.onloadend = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma === -1) {
        reject(new Error("Couldn't encode the recorded audio."));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(blob);
  });
}

/** Computes normalized RMS amplitude around 128 from unsigned 8-bit time-domain PCM samples. */
export function computeRmsFromBytes(samples: Uint8Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const normalized = (samples[i] - 128) / 128;
    sumSq += normalized * normalized;
  }
  return Math.sqrt(sumSq / samples.length);
}

function toPermissionState(state: string | undefined): MicPermissionState {
  if (state === "granted" || state === "prompt" || state === "denied") return state;
  return "unknown";
}

/** Queries the browser Permissions API for microphone state, falling back to `'unknown'`. */
export async function queryMicrophonePermission(): Promise<MicPermissionState> {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) {
    return "unknown";
  }
  try {
    const status = await navigator.permissions.query({
      name: "microphone" as PermissionName,
    });
    return toPermissionState(status.state);
  } catch {
    return "unknown";
  }
}

/** Subscribes to microphone permission state changes and returns a cleanup function. */
export function watchMicrophonePermission(
  onChange: (state: MicPermissionState) => void
): () => void {
  if (typeof navigator === "undefined" || !navigator.permissions?.query) {
    return () => {};
  }

  let cancelled = false;
  let statusRef: PermissionStatus | null = null;
  const handleChange = () => {
    if (cancelled || !statusRef) return;
    onChange(toPermissionState(statusRef.state));
  };

  navigator.permissions
    .query({ name: "microphone" as PermissionName })
    .then((status) => {
      if (cancelled) return;
      statusRef = status;
      status.addEventListener("change", handleChange);
    })
    .catch(() => {
      // Permissions API unsupported for microphone in this browser.
    });

  return () => {
    cancelled = true;
    if (statusRef) {
      statusRef.removeEventListener("change", handleChange);
      statusRef = null;
    }
  };
}

/** Acquires a live microphone stream with voice-processing constraints and automatic fallback. */
export async function acquireMicrophoneStream(): Promise<MediaStream> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function" ||
    typeof MediaRecorder === "undefined"
  ) {
    const err = new Error("Audio recording isn't available in this browser.");
    err.name = "NotFoundError";
    throw err;
  }

  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "OverconstrainedError" || name === "TypeError") {
      return navigator.mediaDevices.getUserMedia({ audio: true });
    }
    throw err;
  }
}

/** Stops all tracks on a `MediaStream` safely. */
export function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped tracks.
    }
  }
}

/** Classifies a `getUserMedia` error into actionable ambient controller policies. */
export function classifyMicError(
  err: unknown,
  context: {
    fromGesture: boolean;
    permissionState: MicPermissionState;
    elapsedMs?: number;
  }
): MicErrorKind {
  const name =
    err && typeof err === "object" && "name" in err && typeof err.name === "string"
      ? err.name
      : "";
  const message =
    err && typeof err === "object" && "message" in err && typeof err.message === "string"
      ? err.message
      : "";

  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "unsupported";
  }
  if (name === "SecurityError" || /gesture|user activation|interaction/i.test(message)) {
    return "gesture-required";
  }
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    if (!context.fromGesture && context.permissionState === "prompt") {
      return "gesture-required";
    }
    if (
      !context.fromGesture &&
      context.permissionState === "unknown" &&
      typeof context.elapsedMs === "number" &&
      context.elapsedMs < GESTURE_REJECT_THRESHOLD_MS
    ) {
      return "gesture-required";
    }
    return "denied";
  }
  return "transient";
}

function createFailOpenMonitor(): SpeechMonitor {
  return {
    resume() {},
    consumeWindowActivity(): WindowSpeechActivity {
      return { measured: false, hasSpeech: true, activeFrames: 0, peakRms: 0 };
    },
    close() {},
  };
}

/**
 * Monitors RMS voice activity across each rolling window.
 *
 * Fails open (`{ measured: false, hasSpeech: true }`) whenever `AudioContext`
 * is unavailable or still suspended/interrupted on iOS Safari before the first
 * tap so real speech is never dropped.
 */
export function createSpeechMonitor(
  stream: MediaStream,
  options: SpeechMonitorOptions = {}
): SpeechMonitor {
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) return createFailOpenMonitor();

  const sampleMs = options.sampleMs ?? DEFAULT_SAMPLE_MS;
  const rmsThreshold = options.rmsThreshold ?? DEFAULT_RMS_THRESHOLD;
  const minActiveFrames = options.minActiveFrames ?? DEFAULT_MIN_ACTIVE_FRAMES;

  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;

  try {
    ctx = new AudioCtx();
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    ctx.resume().catch(() => {});
  } catch {
    try {
      source?.disconnect();
    } catch {
      // ignore
    }
    try {
      analyser?.disconnect();
    } catch {
      // ignore
    }
    ctx?.close().catch(() => {});
    return createFailOpenMonitor();
  }

  const samples = new Uint8Array(analyser.fftSize);
  let measuredFrames = 0;
  let activeFrames = 0;
  let peakRms = 0;
  let closed = false;

  const timer = globalThis.setInterval(() => {
    if (closed || !ctx || !analyser || ctx.state !== "running") return;
    analyser.getByteTimeDomainData(samples);
    const rms = computeRmsFromBytes(samples);
    measuredFrames += 1;
    if (rms > peakRms) peakRms = rms;
    if (rms >= rmsThreshold) activeFrames += 1;
  }, sampleMs);

  return {
    resume() {
      if (closed || !ctx) return;
      if (ctx.state !== "running") {
        ctx.resume().catch(() => {});
      }
    },
    consumeWindowActivity(): WindowSpeechActivity {
      const prevMeasured = measuredFrames;
      const prevActive = activeFrames;
      const prevPeak = peakRms;
      measuredFrames = 0;
      activeFrames = 0;
      peakRms = 0;

      if (prevMeasured < minActiveFrames && prevActive < minActiveFrames) {
        return {
          measured: false,
          hasSpeech: true,
          activeFrames: prevMeasured === 0 ? 0 : prevActive,
          peakRms: prevMeasured === 0 ? 0 : prevPeak,
        };
      }
      return {
        measured: true,
        hasSpeech: prevActive >= minActiveFrames,
        activeFrames: prevActive,
        peakRms: prevPeak,
      };
    },
    close() {
      if (closed) return;
      closed = true;
      globalThis.clearInterval(timer);
      try {
        source?.disconnect();
      } catch {
        // ignore
      }
      try {
        analyser?.disconnect();
      } catch {
        // ignore
      }
      ctx?.close().catch(() => {});
      source = null;
      analyser = null;
      ctx = null;
    },
  };
}

/**
 * Records a single rolling audio window with a fresh `MediaRecorder` at low
 * speech bitrate (~20 kbps) so poor-network uploads stay compact and every
 * emitted `Blob` carries standalone container headers.
 */
export function recordAudioWindow(
  stream: MediaStream,
  durationMs: number
): ActiveWindowRecording {
  const chosenMime = pickRecorderMimeType();
  let recorder: MediaRecorder;
  try {
    recorder = chosenMime
      ? new MediaRecorder(stream, {
          mimeType: chosenMime,
          audioBitsPerSecond: SPEECH_AUDIO_BITS_PER_SECOND,
        })
      : new MediaRecorder(stream, {
          audioBitsPerSecond: SPEECH_AUDIO_BITS_PER_SECOND,
        });
  } catch {
    try {
      recorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream);
    } catch {
      try {
        recorder = new MediaRecorder(stream);
      } catch (err) {
        return {
          promise: Promise.reject(err),
          cancel() {},
        };
      }
    }
  }

  const chunks: Blob[] = [];
  const startedAt = Date.now();
  let cancelled = false;
  let settled = false;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let stopWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  let resolvePromise: ((value: RecordedAudio | null) => void) | null = null;
  let rejectPromise: ((reason?: unknown) => void) | null = null;

  const clearStopTimer = () => {
    if (stopTimer !== null) {
      globalThis.clearTimeout(stopTimer);
      stopTimer = null;
    }
    if (stopWatchdogTimer !== null) {
      globalThis.clearTimeout(stopWatchdogTimer);
      stopWatchdogTimer = null;
    }
  };

  const settleResolve = (value: RecordedAudio | null) => {
    if (settled) return;
    settled = true;
    clearStopTimer();
    resolvePromise?.(value);
  };

  const settleReject = (err: unknown) => {
    if (settled) return;
    settled = true;
    clearStopTimer();
    rejectPromise?.(err);
  };

  const promise = new Promise<RecordedAudio | null>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };

    recorder.onerror = () => {
      if (cancelled) {
        settleResolve(null);
      } else {
        settleReject(new Error("Audio recording stopped unexpectedly."));
      }
    };

    recorder.onstop = () => {
      if (cancelled) {
        settleResolve(null);
        return;
      }
      const mimeType = recorder.mimeType || chosenMime || chunks[0]?.type || "audio/webm";
      const blob = new Blob(chunks, { type: mimeType });
      settleResolve({
        blob,
        blobSize: blob.size,
        mimeType,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    };

    try {
      recorder.start();
    } catch (err) {
      settleReject(err);
      return;
    }

    stopTimer = globalThis.setTimeout(() => {
      stopTimer = null;
      if (cancelled || settled) return;
      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch (err) {
          settleReject(err);
          return;
        }
      }
      if (!cancelled && !settled) {
        stopWatchdogTimer = globalThis.setTimeout(() => {
          stopWatchdogTimer = null;
          if (cancelled || settled) return;
          recorder.ondataavailable = null;
          recorder.onstop = null;
          recorder.onerror = null;
          if (chunks.length > 0) {
            const mimeType =
              recorder.mimeType || chosenMime || chunks[0]?.type || "audio/webm";
            const blob = new Blob(chunks, { type: mimeType });
            settleResolve({
              blob,
              blobSize: blob.size,
              mimeType,
              durationMs: Math.max(0, Date.now() - startedAt),
            });
          } else {
            settleReject(new Error("Audio recording stop timed out."));
          }
        }, RECORDER_STOP_WATCHDOG_MS);
      }
    }, Math.max(0, durationMs));
  });

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    clearStopTimer();
    recorder.ondataavailable = null;
    recorder.onstop = null;
    recorder.onerror = null;
    chunks.length = 0;
    if (recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // Ignore stop errors during cancel.
      }
    }
    settleResolve(null);
  };

  return { promise, cancel };
}
