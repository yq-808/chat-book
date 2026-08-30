/**
 * The star history: an append-only record of what was starred, by whom.
 *
 * Write-only, and nothing in the app reads it back. Every tap on the star — a
 * star AND an un-star, since changing your mind is history too — appends one
 * document. What it is FOR is deliberately not decided here: it is the record to
 * do something with later, and the picker still weights on `marks/index.json`
 * exactly as it did before.
 *
 * Hand-rolled against the Firestore REST API with `fetch`, the same shape as
 * `storage/gcs.ts` against the Storage JSON API and `storage/s3.ts` against
 * SigV4. No SDK: the project's rule is one runtime dependency, and this is one
 * authenticated POST.
 *
 * ## Off unless it is configured
 *
 * `FIRESTORE_PROJECT` set turns it on; unset makes every call a no-op that
 * writes nothing and touches no network. That mirrors the storage switch and is
 * what keeps a laptop and the e2e run hermetic — `test/e2e/harness.ts` clears
 * both variables for the same reason it clears the bucket ones.
 *
 * ## A failed write must never fail a star
 *
 * {@link recordStar} resolves whatever happens. The star is the product; this is
 * a side-record of it, and losing a row of history is not worth showing the
 * holder an error mid-conversation over.
 */

import { authHeader } from "./gcp-token.js";
import { parseRef } from "./refs.js";

const BASE = "https://firestore.googleapis.com/v1";

/** Where the history goes. One collection, one document per tap. */
const COLLECTION = "stars";

/** Firestore's typed-value wire format. Only the three types this writes. */
type Value = { stringValue: string } | { booleanValue: boolean } | { timestampValue: string };

export interface StarEvent {
  /** Who tapped it — see `requestUser` in `core/auth.ts`. */
  user: string;
  /** The full topic reference, `pack:<id>/<topic>`. */
  ref: string;
  /** True for a star, false for an un-star. */
  starred: boolean;
  at: Date;
}

/** Whether the history is switched on. */
export const historyEnabled = (): boolean => Boolean(process.env.FIRESTORE_PROJECT?.trim());

/**
 * The collection endpoint. POSTing to it creates a document with an auto id,
 * which is what an append-only log wants — there is no key to collide on.
 */
export function documentsUrl(
  project: string,
  database = "(default)",
  collection = COLLECTION
): string {
  return `${BASE}/projects/${project}/databases/${encodeURIComponent(database)}/documents/${collection}`;
}

/**
 * One event as Firestore fields.
 *
 * `pack` and `topic` are split out with `parseRef` rather than left for a later
 * reader to re-derive: Firestore cannot query a substring, so a question like
 * "which pack gets starred most" would otherwise mean reading every document.
 * A ref that will not parse still records — the raw string is the useful part,
 * and the route has already validated it anyway.
 */
export function encodeStar(event: StarEvent): { fields: Record<string, Value> } {
  const parsed = parseRef(event.ref);
  return {
    fields: {
      user: { stringValue: event.user },
      ref: { stringValue: event.ref },
      pack: { stringValue: parsed?.sourceId ?? "" },
      topic: { stringValue: parsed?.topicId ?? "" },
      starred: { booleanValue: event.starred },
      at: { timestampValue: event.at.toISOString() },
    },
  };
}

/**
 * Appends one star event. Never rejects.
 *
 * Awaited by its caller rather than left detached, because Cloud Run throttles
 * CPU once the response is sent and a fire-and-forget write can simply not
 * happen. The cost is invisible: the star's POST is already off the render path,
 * since the card moves optimistically.
 */
export async function recordStar(event: StarEvent): Promise<void> {
  const project = process.env.FIRESTORE_PROJECT?.trim();
  if (!project) return;

  try {
    const url = documentsUrl(project, process.env.FIRESTORE_DATABASE?.trim() || undefined);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...(await authHeader()),
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(encodeStar(event)),
    });
    if (!response.ok) {
      console.error(
        `[history] star write failed (${response.status}): ${await safeText(response)}`
      );
    }
  } catch (error) {
    console.error(`[history] ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Best-effort body read for error messages; never throws over the original. */
async function safeText(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 200);
  } catch {
    return "<no body>";
  }
}
