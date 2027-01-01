/**
 * Feedback marks HTTP routes:
 * - POST /api/marks (supports legacy `{ ref, liked }` and rich `{ ref, kind, ... }`)
 * - POST /api/feedback/sync (idempotent batch replay for queued offline feedback)
 */

import { requestUser } from "../../core/auth.js";
import { recordLike } from "../../core/firestore.js";
import {
  BodyTooLargeError,
  InvalidJsonError,
  readBody,
  sendJson,
  sendPayloadTooLarge,
} from "../../core/http.js";
import {
  applyFeedback,
  applyFeedbackBatch,
  isValidRef,
  loadMarks,
  loadUserShown,
  MAX_SYNC_EVENTS,
  recordUserShownBatch,
  userKeyOf,
  type FeedbackSyncEvent,
  type MarkActionKind,
  type SyncEventKind,
} from "../../core/marks.js";
import type { ModuleDef } from "../../core/modules.js";
import type { Depth } from "../../types.js";

const VALID_DEPTHS = new Set<Depth>(["light", "medium", "deep"]);
const FIRESTORE_CONCURRENCY = 10;

function asDepth(value: unknown): Depth | undefined {
  return typeof value === "string" && VALID_DEPTHS.has(value as Depth)
    ? (value as Depth)
    : undefined;
}

function parseMarkKind(body: Record<string, unknown>): MarkActionKind | null {
  if (body.kind === "like" || body.kind === "dislike" || body.kind === "clear") {
    return body.kind;
  }
  if (typeof body.liked === "boolean") {
    return body.liked ? "like" : "clear";
  }
  return null;
}

export const marksModule: ModuleDef = {
  id: "marks",
  title: "Marks",

  routes: [
    {
      method: "POST",
      paths: ["/api/marks"],
      async handle({ req, res }) {
        let raw: unknown;
        try {
          raw = await readBody(req, { maxBytes: 32 * 1024, strictJson: true });
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            sendPayloadTooLarge(res, req, "Mark payload too large.");
            return;
          }
          if (err instanceof InvalidJsonError) {
            sendJson(res, 400, { error: "Expected a JSON request body." });
            return;
          }
          throw err;
        }

        const body = (
          raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
        ) as Record<string, unknown>;

        if (!isValidRef(body.ref)) {
          sendJson(res, 400, {
            error: 'Expected { ref: "pack:<id>/<topic>" | "ai:<id>" }',
          });
          return;
        }

        const kind = parseMarkKind(body);
        if (!kind) {
          sendJson(res, 400, {
            error: 'Expected liked boolean or kind ("like" | "dislike" | "clear")',
          });
          return;
        }

        const result = await applyFeedback({
          ref: body.ref,
          kind,
          at: typeof body.at === "string" ? body.at : undefined,
          opener: typeof body.opener === "string" ? body.opener : undefined,
          sourceId: typeof body.sourceId === "string" ? body.sourceId : undefined,
          sourceTitle:
            typeof body.sourceTitle === "string" ? body.sourceTitle : undefined,
          depth: asDepth(body.depth),
          tags: Array.isArray(body.tags)
            ? body.tags.filter((t): t is string => typeof t === "string")
            : undefined,
        });

        if (result.likeTransition !== undefined) {
          await recordLike({
            user: requestUser(req.headers),
            ref: body.ref,
            liked: result.likeTransition,
            at: new Date(result.at),
          });
        }

        sendJson(res, 200, {
          ok: true,
          ref: body.ref,
          kind: result.kind,
          liked: Boolean(result.marks.liked[body.ref]),
          disliked: Boolean(result.marks.disliked[body.ref]),
          marks: result.marks,
        });
      },
    },
    {
      method: "POST",
      paths: ["/api/feedback/sync"],
      async handle({ req, res }) {
        let raw: unknown;
        try {
          raw = await readBody(req, { maxBytes: 256 * 1024, strictJson: true });
        } catch (err) {
          if (err instanceof BodyTooLargeError) {
            sendPayloadTooLarge(res, req, "Feedback sync batch is too large.");
            return;
          }
          if (err instanceof InvalidJsonError) {
            sendJson(res, 400, { error: "Expected a JSON request body." });
            return;
          }
          throw err;
        }

        const body = (
          raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null
        ) as Record<string, unknown> | null;

        if (!body || !Array.isArray(body.events)) {
          sendJson(res, 400, { error: "Expected { events: FeedbackSyncEvent[] }" });
          return;
        }
        if (body.events.length > MAX_SYNC_EVENTS) {
          sendJson(res, 400, {
            error: `Feedback sync accepts at most ${MAX_SYNC_EVENTS} events per request.`,
          });
          return;
        }

        const events: FeedbackSyncEvent[] = [];
        for (const item of body.events) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            sendJson(res, 400, { error: "Each sync event must be an object." });
            return;
          }
          const rec = item as Record<string, unknown>;
          if (
            typeof rec.clientEventId !== "string" ||
            !rec.clientEventId.trim() ||
            rec.clientEventId.trim().length > 128
          ) {
            sendJson(res, 400, { error: "Each sync event requires a valid clientEventId." });
            return;
          }
          if (!isValidRef(rec.ref)) {
            sendJson(res, 400, { error: "Invalid topic ref in sync event." });
            return;
          }
          if (
            rec.kind !== "like" &&
            rec.kind !== "dislike" &&
            rec.kind !== "clear" &&
            rec.kind !== "shown"
          ) {
            sendJson(res, 400, { error: "Invalid feedback kind in sync event." });
            return;
          }
          if (typeof rec.at !== "string" || Number.isNaN(Date.parse(rec.at))) {
            sendJson(res, 400, { error: "Each sync event requires an ISO timestamp `at`." });
            return;
          }

          const depth = asDepth(rec.depth);
          events.push({
            clientEventId: rec.clientEventId.trim(),
            ref: rec.ref,
            kind: rec.kind as SyncEventKind,
            at: new Date(Date.parse(rec.at)).toISOString(),
            ...(typeof rec.opener === "string" ? { opener: rec.opener } : {}),
            ...(typeof rec.sourceId === "string" ? { sourceId: rec.sourceId } : {}),
            ...(typeof rec.sourceTitle === "string" ? { sourceTitle: rec.sourceTitle } : {}),
            ...(depth ? { depth } : {}),
            ...(Array.isArray(rec.tags)
              ? { tags: rec.tags.filter((t): t is string => typeof t === "string") }
              : {}),
          });
        }

        const user = requestUser(req.headers);
        const feedbackEvents = events.filter((ev) => ev.kind !== "shown");
        const shownEvents = events.filter((ev) => ev.kind === "shown");

        const feedbackOutcome =
          feedbackEvents.length > 0
            ? await applyFeedbackBatch(feedbackEvents)
            : { applied: 0, likeTransitions: [], marks: await loadMarks() };
        const shownOutcome =
          shownEvents.length > 0
            ? await recordUserShownBatch(user, shownEvents)
            : { applied: 0, shown: await loadUserShown(user) };

        for (let i = 0; i < feedbackOutcome.likeTransitions.length; i += FIRESTORE_CONCURRENCY) {
          const chunk = feedbackOutcome.likeTransitions.slice(i, i + FIRESTORE_CONCURRENCY);
          await Promise.all(
            chunk.map((tr) =>
              recordLike({
                user,
                ref: tr.ref,
                liked: tr.liked,
                at: new Date(tr.at),
              })
            )
          );
        }

        sendJson(res, 200, {
          ok: true,
          applied: feedbackOutcome.applied + shownOutcome.applied,
          marks: feedbackOutcome.marks,
          shown: shownOutcome.shown,
          userKey: userKeyOf(user),
        });
      },
    },
  ],
};
