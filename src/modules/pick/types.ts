/** The shapes the picker's one page and local Data Layer consume. */

import type { Marks } from "../../core/marks.js";
import type { Depth, TopicCard, TopicRef } from "../../types.js";
import type { Tone } from "./pick.js";

export interface PickView {
  /** The topic to say. Null only when the notebook is genuinely empty. */
  card: TopicCard | null;
  /** How many topics the draw was made from — the "6 to choose from" on screen. */
  pool: number;
  /** True when every topic had been seen this sitting and the deck was reshuffled. */
  wrapped: boolean;
  scope: {
    /** Only ever set by the CLI's `--pack`; the page draws from the whole shelf. */
    pack?: string;
    depth?: Depth;
    /** Which side of the page's one dimension the draw was made on. */
    tone?: Tone;
  };
}

export interface CatalogResponse {
  cards: TopicCard[];
  marks: Marks;
  /** Per-user shown history (`ref -> ISO timestamp last shown`). */
  shown?: Record<TopicRef, string>;
  /** Opaque per-user key (hash of authenticated identity) for safe client scoping. */
  userKey?: string;
  generatedAt: string;
}
