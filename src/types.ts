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
 * `followups` is the other half of the same problem. A single question buys
 * thirty seconds and then the silence comes back, so each topic carries the two
 * or three places it can go next.
 */
export interface Topic {
  /** Unique within its pack or friend file. Stable — marks are keyed on it. */
  id: string;
  /** The sentence to say, ready to read aloud. */
  opener: string;
  /** Where to take it next, when the first answer runs dry. */
  followups?: string[];
  depth: Depth;
  /** Free labels: "work", "childhood", "silly". Used for filtering, not display. */
  tags?: string[];
  /** A note to yourself about this topic — why it's here, who it landed with. */
  note?: string;
}

/**
 * A themed set of topics, usable with anyone.
 *
 * Packs are the shared shelf; a friend's own list is the private one. Both hold
 * `Topic`, and the difference is only who they suit — which is why {@link
 * TopicRef} carries the source rather than the two being different types.
 */
export interface Pack {
  id: string;
  title: string;
  /** One line on when to reach for this pack. */
  blurb: string;
  /** Shown on the shelf. One character, so the tile stays a tile. */
  emoji: string;
  topics: Topic[];
}

/**
 * Someone you talk to, and what you have ready for them.
 *
 * The per-person list is the reason this app is not just a deck of cards. What
 * works with a colleague is not what works with a sibling, and the thing you
 * meant to ask about — how the move went, whether the cat recovered — is
 * precisely what evaporates the moment you are standing in front of them.
 */
export interface Friend {
  id: string;
  name: string;
  emoji?: string;
  /** How you know them, in your own words: "flatmate '19–'22", "sits opposite". */
  note?: string;
  /** Packs that suit this person, most apt first. Ids from `packs/`. */
  packs: string[];
  /** Topics written for this person alone. */
  topics: Topic[];
  /**
   * Subjects to stay off.
   *
   * Kept in the same file as the openers, deliberately. A list of what to say
   * that does not also hold what not to say is a list that will one day hand you
   * a cheerful question about someone's job three weeks after they lost it.
   */
  avoid?: string[];
}

/**
 * Where a topic came from.
 *
 * Serialised as `pack:warmups/coffee` or `friend:sam/the-move` and used as the
 * mark key, so a topic can be starred without the marks file having to hold a
 * copy of it. Parsed by `refOf` / `parseRef` in `core/refs.ts` — never by hand,
 * because a `/` in an id would otherwise split in the wrong place.
 */
export type TopicRef = string;

/** A topic with its provenance attached — what every page actually renders. */
export interface TopicCard {
  ref: TopicRef;
  topic: Topic;
  /** The pack id or friend id this came from. Kept alongside `ref` because the
   *  picker filters on it, and re-parsing the ref to do that would be the third
   *  place the reference format is known. */
  sourceId: string;
  /** "Warm-ups", or a friend's name. What the card is labelled with. */
  sourceTitle: string;
  sourceEmoji?: string;
  /** True when this came from a friend's own list rather than a shared pack. */
  personal: boolean;
  starred: boolean;
  /** ISO date this was last marked used, when it has been. */
  usedAt?: string;
}

/** What the notebook shelf shows for one pack, without its topics. */
export interface PackSummary {
  id: string;
  title: string;
  blurb: string;
  emoji: string;
  count: number;
  /** How many of this pack's topics are starred. */
  starred: number;
}

/** What the friends list shows for one person, without their topics. */
export interface FriendSummary {
  id: string;
  name: string;
  emoji?: string;
  note?: string;
  /** Topics written for them specifically. */
  count: number;
  /** Their own topics plus everything in the packs they draw from. */
  reach: number;
  /** ISO date any of their topics was last used — the "last talked" line. */
  lastUsed?: string;
}

/** One link in the client's nav. */
export interface NavEntry {
  label: string;
  href: string;
  /** Matches the client's `page` prop, for the active state. */
  page: string;
  /** A single glyph for the bottom bar, where there is no room for words alone. */
  icon: string;
}

/** The `/api/modules` payload: what this deployment has switched on. */
export interface ModulesPayload {
  modules: { id: string; title: string }[];
  nav: NavEntry[];
}
