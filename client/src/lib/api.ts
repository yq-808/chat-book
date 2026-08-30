// Typed wrappers over the app's JSON API. One place that knows the two routes
// there are, and the error convention, instead of a bare fetch in the page.

import type { PickView, Tone } from "./types";

/**
 * The message a failed request should carry.
 *
 * Every error route answers `{ error: "..." }`, and they are written FOR the
 * reader. Falls back to the status when the body is not JSON.
 */
async function failure(res: Response): Promise<Error> {
  const fallback = `${res.status} ${res.statusText}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    return new Error(typeof body.error === "string" && body.error ? body.error : fallback);
  } catch {
    return new Error(fallback);
  }
}

export interface PickQuery {
  /** The one dimension the picker page offers. */
  tone?: Tone;
  /** Refs already seen this sitting, so "Next" moves on. */
  exclude?: string[];
}

/** Deal one topic. */
export async function getPick(query: PickQuery = {}): Promise<PickView> {
  const params = new URLSearchParams();
  if (query.tone) params.set("tone", query.tone);
  if (query.exclude?.length) params.set("exclude", query.exclude.join(","));
  const qs = params.toString();

  const res = await fetch(`/api/pick${qs ? `?${qs}` : ""}`);
  if (!res.ok) throw await failure(res);
  return (await res.json()) as PickView;
}

/**
 * Star a topic, or unstar it.
 *
 * The only mark there is — "Used it" and the six-week cooldown behind it were
 * removed. Nothing lists marks, so the answer is an acknowledgement and the
 * caller wants only that it landed: the star on the card has already moved.
 */
export async function setMark(
  ref: string,
  change: { starred: boolean }
): Promise<void> {
  const res = await fetch("/api/marks", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ref, ...change }),
  });
  if (!res.ok) throw await failure(res);
}
