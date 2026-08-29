/**
 * The content.
 *
 * Every topic the app can deal lives in a pack, and this module is the only
 * thing that reads one. It serves no page and answers no browser request: the
 * app is one screen, and this is what that screen draws from.
 *
 * What is left is therefore two surfaces — `topics()` for the picker, and one
 * CLI command for the laptop where the packs are actually written.
 */

import type { ModuleDef } from "../../core/modules.js";
import { allPackCards, loadPacks, packView, shelfView } from "./packs.js";
import { printShelf } from "./print.js";

export const notebookModule: ModuleDef = {
  id: "notebook",
  title: "Notebook",

  /**
   * Every pack topic, for the picker.
   *
   * `scope.pack` narrows here rather than in the picker so an explicit
   * single-pack draw costs one object read instead of the whole shelf.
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
