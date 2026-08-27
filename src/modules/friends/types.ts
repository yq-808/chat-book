/** The shapes the friends module derives for its two pages. */

import type { FriendSummary, TopicCard } from "../../types.js";

/** The people list. */
export interface PeopleView {
  friends: FriendSummary[];
  /** Files in the bucket that could not be read — same reasoning as the shelf's. */
  problems: string[];
}

/** One person, opened. */
export interface FriendView {
  id: string;
  name: string;
  emoji?: string;
  note?: string;
  /** Pack ids this person draws from. Ids rather than titles: resolving them
   *  would mean reading the notebook module's objects, and the client already
   *  holds the shelf it can look them up in. */
  packs: string[];
  avoid: string[];
  /** Topics written for this person. */
  cards: TopicCard[];
  /** The most recent date any of their topics was used. */
  lastUsed?: string;
}
