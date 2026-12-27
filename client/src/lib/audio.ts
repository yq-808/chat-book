/**
 * Lightweight browser microphone recording helper for iOS Safari & Chrome.
 *
 * Uses `MediaRecorder` directly with zero dependencies, picks the container
 * format each mobile browser actually writes cleanly (`audio/mp4` on WebKit /
 * iOS Safari, `audio/webm;codecs=opus` on Chromium / Android), and guarantees
 * microphone tracks are released the moment recording stops or is cancelled.
 */

export const MAX_RECORD_SECONDS = 45;
export const MIN_RECORD_MS = 1000;

const PREFERRED_MIMES = [
  "audio/mp4",
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
];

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

/** Formats elapsed seconds as `0:08`. */
export function formatElapsed(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

/** Converts an audio `Blob` into raw base64 (without a `data:` prefix). */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Couldn't read the recorded audio."));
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

export interface RecordedAudio {
  blob: Blob;
  mimeType: string;
  durationMs: number;
}

export interface ActiveRecording {
  stop(): Promise<RecordedAudio>;
  cancel(): void;
}

/** Starts capturing microphone audio and returns handles to stop or cancel. */
export async function startAudioRecording(): Promise<ActiveRecording> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function" ||
    typeof MediaRecorder === "undefined"
  ) {
    throw new Error("Audio recording isn't available in this browser.");
  }

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "NotAllowedError" || name === "PermissionDeniedError") {
      throw new Error("Allow microphone access to listen to the conversation.");
    }
    if (name === "NotFoundError" || name === "DevicesNotFoundError") {
      throw new Error("No microphone was found on this device.");
    }
    throw new Error("Couldn't start the microphone.");
  }

  const releaseStream = () => {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore already-stopped tracks.
      }
    }
  };

  const chosenMime = pickRecorderMimeType();
  let recorder: MediaRecorder;
  try {
    recorder = chosenMime
      ? new MediaRecorder(stream, { mimeType: chosenMime })
      : new MediaRecorder(stream);
  } catch {
    try {
      recorder = new MediaRecorder(stream);
    } catch {
      releaseStream();
      throw new Error("This browser couldn't start audio recording.");
    }
  }

  const chunks: Blob[] = [];
  const startedAt = Date.now();
  let finished = false;

  recorder.ondataavailable = (event: BlobEvent) => {
    if (event.data && event.data.size > 0) chunks.push(event.data);
  };

  recorder.start();

  return {
    stop(): Promise<RecordedAudio> {
      return new Promise((resolve, reject) => {
        if (finished) {
          reject(new Error("Recording already ended."));
          return;
        }
        finished = true;

        const finish = () => {
          releaseStream();
          const mimeType =
            recorder.mimeType || chosenMime || chunks[0]?.type || "audio/webm";
          const blob = new Blob(chunks, { type: mimeType });
          resolve({ blob, mimeType, durationMs: Date.now() - startedAt });
        };

        if (recorder.state === "inactive") {
          finish();
          return;
        }

        recorder.onstop = finish;
        recorder.onerror = () => {
          releaseStream();
          reject(new Error("Audio recording stopped unexpectedly."));
        };
        try {
          recorder.stop();
        } catch {
          finish();
        }
      });
    },

    cancel(): void {
      if (finished) return;
      finished = true;
      recorder.onstop = null;
      recorder.onerror = null;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // Ignore stop errors during cancel.
      }
      releaseStream();
    },
  };
}
