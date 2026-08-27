/** Terminal rendering for `chat-book friends`. */

import { daysSince } from "../../core/marks.js";
import type { PeopleView } from "./types.js";

export function printPeople(view: PeopleView): void {
  if (view.friends.length === 0) {
    console.log("\n  No one in the notebook yet. Seed it with `pnpm seed`.\n");
  } else {
    console.log("");
    for (const friend of view.friends) {
      const days = daysSince(friend.lastUsed);
      // "Last talked" is the number that makes this list worth printing: it is
      // the one thing here you would act on, and the reason it reads in days
      // rather than as a date is that "43 days" prompts a message and
      // "2026-07-15" has to be subtracted first.
      const last =
        days === null ? "never used" : days === 0 ? "today" : `${days}d ago`;
      console.log(
        `  ${friend.emoji ?? "·"}  ${friend.name.padEnd(14)} ` +
          `${String(friend.count).padStart(3)} topics   ${last}`
      );
      if (friend.note) console.log(`      ${friend.note}`);
    }
    console.log(`\n  ${view.friends.length} people\n`);
  }

  if (view.problems.length > 0) {
    console.error(`  ${view.problems.length} file(s) could not be read:`);
    for (const problem of view.problems) console.error(`    ! ${problem}`);
    console.error("");
  }
}
