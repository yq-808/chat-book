/** The shapes the notebook module derives for its two pages. */

import type { PackSummary, TopicCard } from "../../types.js";

/** The shelf: every pack, without its topics. */
export interface ShelfView {
  packs: PackSummary[];
  /**
   * Files that are in the bucket but could not be read.
   *
   * Reported rather than skipped. Packs are uploaded by hand, so a malformed one
   * is the expected failure — and a shelf that silently shows eleven packs when
   * twelve were uploaded is the version of that failure nobody notices until
   * they go looking for a topic that is not there.
   */
  problems: string[];
}

/** One pack, opened. */
export interface PackView {
  id: string;
  title: string;
  blurb: string;
  emoji: string;
  cards: TopicCard[];
}
