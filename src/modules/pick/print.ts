/** Terminal rendering for `chat-book pick`. */

import type { PickView } from "./types.js";

export function printPick(view: PickView): void {
  if (!view.card) {
    console.log(
      "\n  Nothing to deal." +
        (view.scope.pack || view.scope.depth
          ? " Try it without --pack / --depth.\n"
          : " Seed the notebook with `pnpm seed`.\n")
    );
    return;
  }

  const { card } = view;

  console.log("");
  console.log(`  ${card.topic.opener}`);
  console.log("");
  for (const followup of card.topic.followups ?? []) {
    console.log(`    → ${followup}`);
  }
  if (card.topic.followups?.length) console.log("");

  const tags = [
    `${card.sourceEmoji ?? "·"} ${card.sourceTitle}`,
    card.topic.depth,
    card.starred ? "★" : null,
    card.usedAt ? `used ${card.usedAt}` : null,
  ].filter(Boolean);
  console.log(`  ${tags.join("  ·  ")}`);
  console.log(`  1 of ${view.pool}${view.resting ? ` (${view.resting} resting)` : ""}`);
  console.log(`\n  ${card.ref}\n`);
}
