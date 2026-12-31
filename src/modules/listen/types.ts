/**
 * Shapes for the audio-listening AI suggestion module.
 *
 * Kept inside `modules/listen/` so no other module needs to import from here
 * (and this module imports no sibling module either).
 */

import type { Depth, TopicCard } from "../../types.js";

/** Coarse tone preference matching the picker's Fun / Real buttons. */
export type ListenTone = "fun" | "real";

/** Compact user style persona summary passed to guide AI suggestions & pivots. */
export interface UserPersonaPromptHint {
  summary?: string;
  preferredDepths?: Depth[];
  preferredThemes?: string[];
  avoidedThemes?: string[];
  styleTags?: string[];
  avoidedStyles?: string[];
}

export interface ListenSuggestRequest {
  /** Base64-encoded audio recorded from the room (raw base64 or data URL). */
  audioBase64: string;
  /** Browser-reported MIME type (e.g. `audio/webm;codecs=opus`, `audio/mp4`). */
  mimeType: string;
  /** Optional tone steer: light/fun vs thoughtful/real. */
  tone?: ListenTone;
  /** Recent openers already shown this sitting so suggestions stay fresh. */
  recentOpeners?: string[];
  /** Optional 1-line summary from the prior ambient cycle for conversation continuity. */
  previousHeard?: string;
  /** Openers the holder explicitly disliked so similar topics are strongly avoided. */
  dislikedOpeners?: string[];
  /** Recently liked openers currently on resurfacing cooldown (generate fresh variations, not repeats). */
  cooldownOpeners?: string[];
  /** Cumulative inferred user style profile guiding tone, depth, and serendipitous pivots. */
  userPersona?: UserPersonaPromptHint;
}

export interface ListenSuggestResponse {
  /** Short 1-line summary of what the room was just talking about. */
  heard: string;
  /** Language detected in the conversation (e.g. `en`, `zh`). */
  language: string;
  /** 1–3 ready-to-read-aloud next-topic cards bridging from the chat. */
  cards: TopicCard[];
  /** True when the clip was mostly silence or unintelligible noise. */
  quiet: boolean;
  /** Free-tier Gemini model that generated the suggestions. */
  model: string;
}

export interface ListenStatus {
  configured: boolean;
  models: string[];
  maxAudioBytes: number;
}
