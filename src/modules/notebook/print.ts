/** Terminal rendering for `chat-book packs`. */

import type { Pack } from "../../types.js";
import type { ShelfView } from "./types.js";

export function printShelf(view: ShelfView, packs: Pack[]): void {
  if (view.packs.length === 0) {
    console.log("\n  Nothing on the shelf yet. Seed it with `pnpm seed`.\n");
  } else {
    console.log("");
    for (const pack of view.packs) {
      const stars = pack.starred > 0 ? `  ★${pack.starred}` : "";
      console.log(`  ${pack.emoji}  ${pack.title}  (${pack.count})${stars}`);
      if (pack.blurb) console.log(`      ${pack.blurb}`);
    }
    const total = packs.reduce((sum, p) => sum + p.topics.length, 0);
    console.log(`\n  ${view.packs.length} packs · ${total} topics\n`);
  }

  // Loudly, at the end, where it is the last thing read. A malformed pack is a
  // file the holder uploaded and believes is live.
  if (view.problems.length > 0) {
    console.error(`  ${view.problems.length} file(s) could not be read:`);
    for (const problem of view.problems) console.error(`    ! ${problem}`);
    console.error("");
  }
}
