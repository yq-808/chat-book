/** The shape the picker's one page renders. */

import type { Depth, TopicCard } from "../../types.js";
import type { Tone } from "./pick.js";

export interface PickView {
  /** The topic to say. Null only when the notebook is genuinely empty. */
  card: TopicCard | null;
  /** How many topics the draw was made from — the "of 214" on screen. */
  pool: number;
  /** How many of those are resting after recent use. */
  resting: number;
  /** True when every topic had been seen this sitting and the deck was reshuffled. */
  wrapped: boolean;
  scope: {
    friend?: string;
    pack?: string;
    depth?: Depth;
    /** Which side of the page's one dimension the draw was made on. */
    tone?: Tone;
    /** What to call the scope on screen, when a module supplied a name. */
    label?: string;
  };
  /** Subjects to keep off, when a scope named any. */
  avoid: string[];
}
