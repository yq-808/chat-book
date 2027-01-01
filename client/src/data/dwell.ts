// Pure, unit-testable implicit dwell-time + live room-audio engagement classifier
// (zero React or DOM imports).

export const QUICK_SKIP_MAX_MS = 3_500;
export const ENGAGE_MIN_MS = 14_000;
export const ENGAGE_WITH_AUDIO_MIN_MS = 8_000;

export type ImplicitSignal = "engage" | "skip" | "neutral";

export interface DwellThresholds {
  quickSkipMaxMs?: number;
  engageMinMs?: number;
  engageWithAudioMinMs?: number;
}

function resolveThreshold(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

/**
 * Classifies how the table engaged with a displayed leading-edge card using
 * accumulated visible dwell time and whether ambient room speech was detected
 * while the card was on screen.
 *
 * Non-finite clocks fail safe to "neutral" so a bad timestamp never pollutes
 * background taste weighting.
 */
export function classifyCardDwell(
  visibleMs: number,
  audioHeardOnCard: boolean,
  thresholds?: DwellThresholds
): ImplicitSignal {
  if (!Number.isFinite(visibleMs)) return "neutral";
  const safeMs = Math.max(0, visibleMs);
  const quickSkipMaxMs = resolveThreshold(
    thresholds?.quickSkipMaxMs,
    QUICK_SKIP_MAX_MS
  );
  const engageMinMs = resolveThreshold(thresholds?.engageMinMs, ENGAGE_MIN_MS);
  const engageWithAudioMinMs = resolveThreshold(
    thresholds?.engageWithAudioMinMs,
    ENGAGE_WITH_AUDIO_MIN_MS
  );

  if (
    safeMs >= engageMinMs ||
    (audioHeardOnCard && safeMs >= engageWithAudioMinMs)
  ) {
    return "engage";
  }
  if (safeMs < quickSkipMaxMs && !audioHeardOnCard) {
    return "skip";
  }
  return "neutral";
}
