/**
 * Stars, and what you have already used.
 *
 * Thin by design: the store shape and the write path live in `core/marks.ts`,
 * because the picker reads marks and may not import this one. What is left here
 * is the single route the two taps on the card POST to.
 *
 * There is no page and no GET. A list of everything you have starred was a
 * destination, and this app is one screen — a star's whole job now is to make a
 * topic come up more often, and a "used" mark's is to keep it from coming up
 * again next week. Both are read by the draw, not by a reader.
 */

import { readBody, sendJson } from "../../core/http.js";
import { setStarred, setUsed, clearUsed } from "../../core/marks.js";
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
        const body = (await readBody(req)) as {
          ref?: string;
          starred?: boolean;
          used?: boolean;
        };

        // The ref becomes a key inside the stored marks object, so it is checked
        // for shape rather than trusted — a malformed one would be a mark that
        // can be written and never matched.
        if (typeof body.ref !== "string" || !parseRef(body.ref)) {
          sendJson(res, 400, { error: 'Expected { ref: "pack:<id>/<topic>" }' });
          return;
        }
        if (typeof body.starred !== "boolean" && typeof body.used !== "boolean") {
          sendJson(res, 400, { error: "Expected starred and/or used to be a boolean" });
          return;
        }

        if (typeof body.starred === "boolean") await setStarred(body.ref, body.starred);
        if (typeof body.used === "boolean") {
          await (body.used ? setUsed(body.ref) : clearUsed(body.ref));
        }

        // An acknowledgement, not a view: nothing on screen lists marks, and the
        // card that sent this already shows the change optimistically. What the
        // caller needs to know is that it landed.
        sendJson(res, 200, { ok: true });
      },
    },
  ],
};
