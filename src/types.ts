/**
 * The shared vocabulary: the shapes the store holds and every module reads.
 *
 * The rule that keeps this file small — a type belongs here only if something
 * outside `modules/` names it. A shape derived by one module for one page lives
 * with that module (`modules/<id>/types.ts`).
 */

/** How much of the room a topic asks for. Drives both colour and ordering. */
export type Depth = "light" | "medium" | "deep";

/**
 * One thing to talk about.
 *
 * `opener` is deliberately the sentence you SAY, not a subject heading. "Travel"
 * is a category and leaves you exactly where you started; "What's the last place
 * you went that you'd actually go back to?" is a thing a person can answer. The
 * whole app is worthless if the card still needs translating into words while
 * someone is looking at you.
 *
 * It is also written for a TABLE rather than for one listener. The app is opened
 * where a group has gone quiet, so an opener that only one person can answer
 * leaves everyone else waiting — the test every one of them has to pass is that
 * anybody there could go first, and that the answers are worth comparing.
 *
 * `followups` is the other half of the same problem. A single question buys
 * thirty seconds and then the silence comes back, so each topic carries the two
 * or three places it can go next — and in a group the best of those pass the
 * question on rather than digging further into the first answer.
 */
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

/**
 * A themed set of topics.
 *
 * The whole shelf, and the only kind of content there is: one object per pack at
 * `packs/<id>.json`, uploaded ahead of time. There is no per-person list any
 * more — a topic written for one person is a topic the rest of the table sits
 * through, which is the opposite of what this app is for.
 */
export interface Pack {
  id: string;
  title: string;
  /** One line on when to reach for this pack. */
  blurb: string;
  /** One character, so a listing stays a listing. */
  emoji: string;
  topics: Topic[];
}

/**
 * Where a topic came from.
 *
 * Serialised as `pack:warm-ups/coffee-order` and used as the mark key, so a
 * topic can be starred without the marks file having to hold a copy of it.
 * Parsed by `refOf` / `parseRef` in `core/refs.ts` — never by hand, because a
 * `/` in an id would otherwise split in the wrong place.
 */
export type TopicRef = string;

/** A topic with its provenance attached — what the card actually renders. */
export interface TopicCard {
  ref: TopicRef;
  topic: Topic;
  /** The pack id this came from. Kept alongside `ref` because the picker filters
   *  on it, and re-parsing the ref to do that would be the third place the
   *  reference format is known. */
  sourceId: string;
  /** "Warm-ups". What the card is labelled with. */
  sourceTitle: string;
  sourceEmoji?: string;
  starred: boolean;
  /** ISO date this was last marked used, when it has been. */
  usedAt?: string;
}

/** What `chat-book packs` shows for one pack, without its topics. */
export interface PackSummary {
  id: string;
  title: string;
  blurb: string;
  emoji: string;
  count: number;
  /** How many of this pack's topics are starred. */
  starred: number;
}
