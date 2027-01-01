/**
 * The picker — and the whole of the app's web surface.
 *
 * Serves `/`, `GET /api/pick`, `GET /api/catalog` for full local Data Layer
 * hydration, and the `pick` CLI command.
 */

import { requestUser } from "../../core/auth.js";
import { sendJson } from "../../core/http.js";
import {
  decorate,
  loadMarks,
  loadUserShown,
  userKeyOf,
} from "../../core/marks.js";
import type { ModuleDef } from "../../core/modules.js";
import type { Depth } from "../../types.js";
import { asTone, draw } from "./pick.js";
import { printPick } from "./print.js";
import type { CatalogResponse } from "./types.js";

const MAX_EXCLUDE = 60;

const asDepth = (value: string | null): Depth | undefined =>
  value === "light" || value === "medium" || value === "deep" ? value : undefined;

export const pickModule: ModuleDef = {
  id: "pick",
  title: "Pick",

  pages: [{ paths: ["/"], file: "index.html" }],

  routes: [
    {
      method: "GET",
      paths: ["/api/pick"],
      async handle({ req, res, url, modules }) {
        const params = url.searchParams;
        const seed = Number(params.get("seed"));
        const user = requestUser(req.headers);
        const [marks, shown] = await Promise.all([
          loadMarks(),
          loadUserShown(user),
        ]);

        const view = await draw(
          modules,
          { pack: params.get("pack") ?? undefined },
          {
            exclude: (params.get("exclude") ?? "")
              .split(",")
              .filter(Boolean)
              .slice(0, MAX_EXCLUDE),
            depth: asDepth(params.get("depth")),
            tone: asTone(params.get("tone")),
            seed: Number.isFinite(seed) && params.has("seed") ? seed : undefined,
            marks,
            shown,
          }
        );

        sendJson(res, 200, view);
      },
    },
    {
      method: "GET",
      paths: ["/api/catalog"],
      async handle({ req, res, modules }) {
        const user = requestUser(req.headers);
        const [pools, marks, shown] = await Promise.all([
          Promise.all(modules.filter((m) => m.topics).map((m) => m.topics!({}))),
          loadMarks(),
          loadUserShown(user),
        ]);
        const cards = decorate(
          pools.flatMap((pool) => pool.cards),
          marks
        );
        const body: CatalogResponse = {
          cards,
          marks,
          shown,
          userKey: userKeyOf(user),
          generatedAt: new Date().toISOString(),
        };
        sendJson(res, 200, body);
      },
    },
  ],

  commands: [
    {
      name: "pick",
      summary: "deal one topic (--pack <id>, --tone fun|real, --depth light|medium|deep)",
      async run({ args }) {
        const { enabledModules } = await import("../../core/modules.js");
        const { ALL_MODULES } = await import("../index.js");
        const marks = await loadMarks();

        const view = await draw(
          enabledModules(ALL_MODULES),
          { pack: typeof args.pack === "string" ? args.pack : undefined },
          {
            depth: asDepth(typeof args.depth === "string" ? args.depth : null),
            tone: asTone(typeof args.tone === "string" ? args.tone : null),
            marks,
          }
        );

        if (args.json) console.log(JSON.stringify(view, null, 2));
        else printPick(view);
      },
    },
  ],
};
