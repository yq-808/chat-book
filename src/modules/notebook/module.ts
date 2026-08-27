/**
 * The shared shelf: themed packs of topics that work with anyone.
 *
 * The generic half of the notebook. Its counterpart is `friends/`, which holds
 * what you have ready for one particular person; between them they are the two
 * answers to "what do I say", and the picker draws from both.
 */

import { sendJson } from "../../core/http.js";
import type { ModuleDef } from "../../core/modules.js";
import { allPackCards, loadPacks, packView, shelfView } from "./packs.js";
import { printShelf } from "./print.js";

export const notebookModule: ModuleDef = {
  id: "notebook",
  title: "Notebook",

  pages: [
    { paths: ["/notebook"], file: "notebook.html" },
    { paths: ["/pack"], file: "pack.html" },
  ],
  nav: [{ label: "Notebook", href: "/notebook", page: "notebook", icon: "📓" }],

  routes: [
    {
      method: "GET",
      paths: ["/api/packs"],
      async handle({ res }) {
        sendJson(res, 200, await shelfView());
      },
    },
    {
      method: "GET",
      paths: ["/api/pack"],
      async handle({ res, url }) {
        const id = url.searchParams.get("id");
        if (!id) {
          sendJson(res, 400, { error: "Expected ?id=<pack>" });
          return;
        }
        const view = await packView(id);
        // 404 rather than an empty pack: a link to a pack that was deleted (or
        // never uploaded) should say so, not render a shelf item with nothing on
        // it and leave you wondering whether the pack is empty or gone.
        if (!view) {
          sendJson(res, 404, { error: `No pack "${id}"` });
          return;
        }
        sendJson(res, 200, view);
      },
    },
  ],

  /**
   * Every pack topic, for the picker.
   *
   * `scope.pack` narrows here rather than in the picker so an explicit
   * single-pack draw costs one object read instead of the whole shelf.
   * `scope.friend` is deliberately NOT honoured — this module has no idea which
   * packs suit which person, and the friends module supplies that as
   * `scopePacks` for the picker to intersect with.
   */
  async topics(scope) {
    if (scope.pack) {
      const view = await packView(scope.pack);
      return { cards: view?.cards ?? [] };
    }
    return { cards: await allPackCards() };
  },

  commands: [
    {
      name: "packs",
      summary: "list the packs on the shelf",
      async run({ args }) {
        const view = await shelfView();
        if (args.json) console.log(JSON.stringify(view, null, 2));
        else printShelf(view, (await loadPacks()).packs);
      },
    },
  ],
};
