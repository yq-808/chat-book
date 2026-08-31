/**
 * Likes.
 *
 * Thin by design: the store shape and the write path live in `core/marks.ts`,
 * because the picker reads marks and may not import this one. What is left here
 * is the single route the one tap on the card POSTs to.
 *
 * There is no page and no GET. A list of everything you have liked was a
 * destination, and this app is one screen — a like's whole job is to make a
 * topic come up more often, and that is read by the draw, not by a reader.
 *
 * A tap writes in two places. `marks/index.json` is the live state the picker
 * weights on; `core/firestore.ts` appends a dated, attributed row to a history
 * nothing reads yet. The second is a side-record and cannot fail the first.
 */

import { requestUser } from "../../core/auth.js";
import { recordLike } from "../../core/firestore.js";
import { readBody, sendJson } from "../../core/http.js";
import { setLiked } from "../../core/marks.js";
import type { ModuleDef } from "../../core/modules.js";
import { parseRef } from "../../core/refs.js";

export const marksModule: ModuleDef = {
  id: "marks",
  title: "Marks",

  routes: [
    {
      method: "POST",
      paths: ["/api/marks"],
      async handle({ req, res }) {
        const body = (await readBody(req)) as { ref?: string; liked?: boolean };

        // The ref becomes a key inside the stored marks object, so it is checked
        // for shape rather than trusted — a malformed one would be a mark that
        // can be written and never matched.
        if (typeof body.ref !== "string" || !parseRef(body.ref)) {
          sendJson(res, 400, { error: 'Expected { ref: "pack:<id>/<topic>" }' });
          return;
        }
        if (typeof body.liked !== "boolean") {
          sendJson(res, 400, { error: "Expected liked to be a boolean" });
          return;
        }

        await setLiked(body.ref, body.liked);

        // The history, after the mark that matters has landed. `recordLike`
        // never rejects and is a no-op unless FIRESTORE_PROJECT is set, so this
        // can neither fail the like nor slow down a laptop. Awaited rather than
        // detached: Cloud Run throttles CPU once the response is sent.
        await recordLike({
          user: requestUser(req.headers),
          ref: body.ref,
          liked: body.liked,
          at: new Date(),
        });

        // An acknowledgement, not a view: nothing on screen lists marks, and the
        // card that sent this already shows the change optimistically. What the
        // caller needs to know is that it landed.
        sendJson(res, 200, { ok: true });
      },
    },
  ],
};
