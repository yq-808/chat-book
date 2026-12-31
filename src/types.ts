/**
 * The shared vocabulary: the shapes the store holds and every module reads.
 *
 * The rule that keeps this file small — a type belongs here only if something
 * outside `modules/` names it. A shape derived by one module for one page lives
 * with that module (`modules/<id>/types.ts`).
 */

/** How much of the room a topic asks for. Drives both colour and ordering. */
export type Depth = "light" | "medium" | "deep";

export interface Topic {
  /** Unique within its pack. Stable — marks are keyed on it. */
  id: string;
  /** The sentence to say, ready to read aloud. */
  opener: string;
  /** Where to take it next, when the first answer runs dry. */
  followups?: string[];
  depth: Depth;
  /** Free labels: "work", "childhood", "silly". Used for filtering, not display. */
  tags?: string[];
  /** A note to yourself about this topic — why it's here, how it landed. */
  note?: string;
}

export interface Pack {
  id: string;
  title: string;
  /** One line on when to reach for this pack. */
  blurb: string;
  /** One character, so a listing stays a listing. */
  emoji: string;
  topics: Topic[];
}

export type TopicRef = string;

/** A topic with its provenance attached — what the card actually renders. */
export interface TopicCard {
  ref: TopicRef;
  topic: Topic;
  /** The pack id this came from. */
  sourceId: string;
  /** "Warm-ups". What the card is labelled with. */
  sourceTitle: string;
  sourceEmoji?: string;
  liked: boolean;
  disliked?: boolean;
  likedAt?: string;
}

/** What `chat-book packs` shows for one pack, without its topics. */
export interface PackSummary {
  id: string;
  title: string;
  blurb: string;
  emoji: string;
  count: number;
  /** How many of this pack's topics are liked. */
  liked: number;
}
