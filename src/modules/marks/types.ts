/** The shape the saved page renders. */

import type { TopicCard } from "../../types.js";

export interface SavedView {
  /** Starred topics, newest star first. */
  starred: TopicCard[];
  /** Recently used, newest first — the "what have I already asked" log. */
  recent: TopicCard[];
  /** Marks whose topic no longer exists (a pack deleted, an id renamed). */
  orphaned: number;
}
