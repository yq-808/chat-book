/**
 * Stars, and what you have already used.
 *
 * Thin by design: the store shape and the write path live in `core/marks.ts`,
 * because three other modules read marks and none of them may import this one.
 * What is left here is the HTTP surface and the page that lists them.
 *
 * The page earns its place separately from the shelf. A star means "this one
 * worked", and the set of things that have worked is the shortest useful list in
 * the app — it is what you open when you want a sure thing rather than a
 * surprise.
 */

import { readBody, sendJson } from "../../core/http.js";
import { loadMarks, setStarred, setUsed, clearUsed } from "../../core/marks.js";
import type { ModuleDef, TopicPool } from "../../core/modules.js";
import { parseRef } from "../../core/refs.js";
import type { TopicCard } from "../../types.js";
import type { SavedView } from "./types.js";

/** How many recently-used topics the page shows. A log, not an archive. */
const RECENT_LIMIT = 30;

/** Everything every module holds, marks applied. */
async function allCards(modules: ModuleDef[]): Promise<TopicCard[]> {
  const pools: TopicPool[] = await Promise.all(
    modules.filter((m) => m.topics).map((m) => m.topics!({ all: true }))
  );
  return pools.flatMap((pool) => pool.cards);
}

async function savedView(modules: ModuleDef[]): Promise<SavedView> {
  const [cards, marks] = await Promise.all([allCards(modules), loadMarks()]);
  const byRef = new Map(cards.map((card) => [card.ref, card]));

  // Walk the MARKS rather than filtering the cards, so the stored order (newest
  // star first) is what the page shows. Filtering the cards would order them by
  // whichever pack happened to load first, which is no order at all.
  const starred = marks.starred
    .map((ref) => byRef.get(ref))
    .filter((card): card is TopicCard => Boolean(card));

  const recent = Object.entries(marks.used)
    .sort((a, b) => (a[1] < b[1] ? 1 : -1))
    .map(([ref]) => byRef.get(ref))
    .filter((card): card is TopicCard => Boolean(card))
    .slice(0, RECENT_LIMIT);

  // A mark whose topic is gone — a pack deleted, a topic id renamed. Counted
  // rather than listed: there is nothing to show and nothing to tap, but a
  // starred count that silently shrinks is worth one line of explanation.
  const orphaned =
    marks.starred.length - starred.length +
    (Object.keys(marks.used).length - Object.keys(marks.used).filter((r) => byRef.has(r)).length);

  return { starred, recent, orphaned };
}

export const marksModule: ModuleDef = {
  id: "marks",
  title: "Saved",

  pages: [{ paths: ["/saved"], file: "saved.html" }],
  nav: [{ label: "Saved", href: "/saved", page: "saved", icon: "★" }],

  routes: [
    {
      method: "GET",
      paths: ["/api/marks"],
      async handle({ res, modules }) {
        sendJson(res, 200, await savedView(modules));
      },
    },
    {
      method: "POST",
      paths: ["/api/marks"],
      async handle({ req, res, modules }) {
        const body = (await readBody(req)) as {
          ref?: string;
          starred?: boolean;
          used?: boolean;
        };

        // The ref becomes a key inside the stored marks object, so it is checked
        // for shape rather than trusted — a malformed one would be a mark that
        // can be written and never matched.
        if (typeof body.ref !== "string" || !parseRef(body.ref)) {
          sendJson(res, 400, {
            error: 'Expected { ref: "pack:<id>/<topic>" | "friend:<id>/<topic>" }',
          });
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

        // Return the whole refreshed view, so a tap on the saved page re-renders
        // from what was actually stored rather than from what the client hoped.
        sendJson(res, 200, await savedView(modules));
      },
    },
  ],
};
