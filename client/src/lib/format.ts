// The handful of strings the card renders.

/** Whole days between an ISO date and today, or null when there is no date. */
export function daysSince(isoDate: string | undefined): number | null {
  if (!isoDate) return null;
  const then = Date.parse(isoDate);
  if (Number.isNaN(then)) return null;
  return Math.floor((Date.now() - then) / 86_400_000);
}

/**
 * "today" / "3 days ago" / "7 weeks ago" / "never".
 *
 * Relative rather than absolute on purpose: this is read to decide whether to
 * ask something again, and "6 weeks ago" answers that directly while
 * "2026-07-15" has to be subtracted first — in a pub, mid-conversation.
 */
export function ago(isoDate: string | undefined): string {
  const days = daysSince(isoDate);
  if (days === null) return "never";
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  return `${Math.round(days / 30)} months ago`;
}
