/**
 * The picker — and the app's front door.
 *
 * It owns `/` deliberately. The moment this exists for is one where you have
 * already stopped listening to your own conversation to get your phone out, and
 * a home screen you then have to navigate from is a home screen that has spent
 * the only budget there was. Opening the app deals a card.
 */

import { sendJson } from "../../core/http.js";
import type { ModuleDef } from "../../core/modules.js";
import type { Depth } from "../../types.js";
import { asTone, draw } from "./pick.js";
import { printPick } from "./print.js";

/** How many "seen this sitting" refs the route will honour. Beyond this the URL
 *  is doing the work of a session store, badly — and the reshuffle in `draw` is
 *  the right answer to a genuinely exhausted deck anyway. */
const MAX_EXCLUDE = 60;

const asDepth = (value: string | null): Depth | undefined =>
  value === "light" || value === "medium" || value === "deep" ? value : undefined;

export const pickModule: ModuleDef = {
  id: "pick",
  title: "Pick",

  // `/` and `/pick` are the same page. The alias exists so the nav has a
  // canonical href to mark active, without `/` and `/pick` looking like two
  // different places.
  pages: [{ paths: ["/", "/pick"], file: "index.html" }],
  nav: [{ label: "Pick", href: "/", page: "pick", icon: "🎲" }],

  routes: [
    {
      method: "GET",
      paths: ["/api/pick"],
      async handle({ res, url, modules }) {
        const params = url.searchParams;
        const seed = Number(params.get("seed"));

        const view = await draw(
          modules,
          {
            friend: params.get("friend") ?? undefined,
            pack: params.get("pack") ?? undefined,
          },
          {
            exclude: (params.get("exclude") ?? "")
              .split(",")
              .filter(Boolean)
              .slice(0, MAX_EXCLUDE),
            depth: asDepth(params.get("depth")),
            tone: asTone(params.get("tone")),
            seed: Number.isFinite(seed) && params.has("seed") ? seed : undefined,
          }
        );

        // 200 with a null card, not 404. "There is nothing here" is a state the
        // page renders (with a link to the shelf), not an error — and an empty
        // notebook on first run is the most likely way to meet it.
        sendJson(res, 200, view);
      },
    },
  ],

  commands: [
    {
      name: "pick",
      summary:
        "deal one topic (--friend <id>, --pack <id>, --tone fun|real, --depth light|medium|deep)",
      async run({ args }) {
        // The CLI builds its own module list rather than receiving one: commands
        // run outside the server, where there is no route context to carry it.
        const { enabledModules } = await import("../../core/modules.js");
        const { ALL_MODULES } = await import("../index.js");

        const view = await draw(
          enabledModules(ALL_MODULES),
          {
            friend: typeof args.friend === "string" ? args.friend : undefined,
            pack: typeof args.pack === "string" ? args.pack : undefined,
          },
          {
            depth: asDepth(typeof args.depth === "string" ? args.depth : null),
            tone: asTone(typeof args.tone === "string" ? args.tone : null),
          }
        );

        if (args.json) console.log(JSON.stringify(view, null, 2));
        else printPick(view);
      },
    },
  ],
};
