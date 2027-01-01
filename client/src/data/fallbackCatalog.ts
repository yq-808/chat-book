// Bundled 0ms English starter deck for cold-start offline, lie-fi, and
// captive-Wi-Fi boots.
//
// Every opener follows Chat Book's exact voice: asked once, out loud, to the
// air and to nobody in particular — anyone can pick it up, anyone can let it
// pass, and the follow-ups widen the question rather than pressing whoever
// answered.
//
// Tagged with `builtin:` refs so starter cards never pollute `persisted.catalog`
// counts or `/api/feedback/sync` server `pack:*` validation, while still
// participating in local quick-skip suppression, engagement cooldowns, and User
// Style Persona inference.

import type { TopicCard } from "../lib/types";

export const BUNDLED_REF_PREFIX = "builtin:";

export function isBundledFallbackRef(ref: string): boolean {
  return ref.startsWith(BUNDLED_REF_PREFIX);
}

export const BUNDLED_FALLBACK_CATALOG: readonly TopicCard[] = [
  {
    ref: "builtin:warm-ups/tiny-luxury",
    sourceId: "warm-ups",
    sourceTitle: "Warm-ups",
    sourceEmoji: "🌤",
    liked: false,
    topic: {
      id: "tiny-luxury",
      depth: "light",
      opener: "What's a ridiculously small luxury you refuse to give up?",
      followups: [
        "What makes it feel worth it every single time?",
        "Is there a cheap version of it that somehow hits even better?",
      ],
      tags: ["everyday", "habits"],
    },
  },
  {
    ref: "builtin:opinions/harmless-hill",
    sourceId: "opinions",
    sourceTitle: "Opinions",
    sourceEmoji: "🔥",
    liked: false,
    topic: {
      id: "harmless-hill",
      depth: "light",
      opener:
        "Anyone got a completely harmless opinion they'd defend way too hard?",
      followups: [
        "Has anyone ever actually talked you out of one?",
        "Anyone here quietly on the opposite side of it?",
      ],
      tags: ["opinions", "playful"],
    },
  },
  {
    ref: "builtin:warm-ups/lazy-meal",
    sourceId: "warm-ups",
    sourceTitle: "Warm-ups",
    sourceEmoji: "🌤",
    liked: false,
    topic: {
      id: "lazy-meal",
      depth: "light",
      opener:
        "What's the lazy meal that never lets you down when you're completely wiped?",
      followups: [
        "Where did that one start — home, school, or pure necessity?",
        "Is there a food that only makes sense at a strangely specific hour?",
      ],
      tags: ["food", "routines"],
    },
  },
  {
    ref: "builtin:rescue/quiet-upgrade",
    sourceId: "rescue",
    sourceTitle: "Rescue",
    sourceEmoji: "🛟",
    liked: false,
    topic: {
      id: "quiet-upgrade",
      depth: "light",
      opener:
        "Has anyone made a tiny change to their week lately that actually stuck?",
      followups: [
        "Did you expect it to work, or was it an accident?",
        "What's the one everybody recommends that never worked for you?",
      ],
      tags: ["routines", "everyday"],
    },
  },
  {
    ref: "builtin:hypotheticals/extra-hour",
    sourceId: "hypotheticals",
    sourceTitle: "Hypotheticals",
    sourceEmoji: "🎲",
    liked: false,
    topic: {
      id: "extra-hour",
      depth: "light",
      opener:
        "If an extra unscheduled hour quietly appeared every afternoon, what would actually happen to it?",
      followups: [
        "Would you guard it, or would errands eat it inside a week?",
        "Morning hour or late-night hour — does that change the answer?",
      ],
      tags: ["hypotheticals", "time"],
    },
  },
  {
    ref: "builtin:opinions/quiet-turnaround",
    sourceId: "opinions",
    sourceTitle: "Opinions",
    sourceEmoji: "🔥",
    liked: false,
    topic: {
      id: "quiet-turnaround",
      depth: "medium",
      opener:
        "What's something you used to swear you hated that you genuinely enjoy now?",
      followups: [
        "Was there a single moment that flipped it, or did you just wear down?",
        "Anything you suspect you'll end up liking five years from now?",
      ],
      tags: ["taste", "change"],
    },
  },
  {
    ref: "builtin:memory-lane/late-advice",
    sourceId: "memory-lane",
    sourceTitle: "Memory lane",
    sourceEmoji: "📼",
    liked: false,
    topic: {
      id: "late-advice",
      depth: "medium",
      opener:
        "What's a piece of advice you only properly understood a few years after hearing it?",
      followups: [
        "Would younger you have listened even if someone explained it better?",
        "Why do the offhand remarks seem to stick longer than the serious talks?",
      ],
      tags: ["perspective", "memory"],
    },
  },
  {
    ref: "builtin:right-now/third-place",
    sourceId: "right-now",
    sourceTitle: "Right now",
    sourceEmoji: "📅",
    liked: false,
    topic: {
      id: "third-place",
      depth: "medium",
      opener:
        "Where do you go when you want to be around people without really having to talk?",
      followups: [
        "What makes a place feel immediately easy to linger in?",
        "Is there a spot like that you still miss that closed down?",
      ],
      tags: ["places", "cities"],
    },
  },
  {
    ref: "builtin:memory-lane/stranger-kindness",
    sourceId: "memory-lane",
    sourceTitle: "Memory lane",
    sourceEmoji: "📼",
    liked: false,
    topic: {
      id: "stranger-kindness",
      depth: "medium",
      opener:
        "Anyone still think about a small kindness from a stranger years after it happened?",
      followups: [
        "Why do the tiny ones stay sharper than big favors?",
        "Does it ever make you do the same thing for someone else without saying why?",
      ],
      tags: ["people", "stories"],
    },
  },
  {
    ref: "builtin:deep-cuts/past-dinner",
    sourceId: "deep-cuts",
    sourceTitle: "Deep cuts",
    sourceEmoji: "🌊",
    liked: false,
    topic: {
      id: "past-dinner",
      depth: "deep",
      opener:
        "Is there an earlier version of yourself you'd actually enjoy sitting down to dinner with?",
      followups: [
        "What would surprise them most about how things turned out?",
        "What would they immediately tease you about?",
      ],
      tags: ["identity", "reflection"],
    },
  },
  {
    ref: "builtin:deep-cuts/feeling-home",
    sourceId: "deep-cuts",
    sourceTitle: "Deep cuts",
    sourceEmoji: "🌊",
    liked: false,
    topic: {
      id: "feeling-home",
      depth: "deep",
      opener:
        "When does a new place stop feeling like somewhere you're visiting and start feeling like yours?",
      followups: [
        "Is it a routine, a person, or the day you stop checking the map?",
        "Anyone ever felt unexpectedly at home somewhere on day one?",
      ],
      tags: ["belonging", "places"],
    },
  },
  {
    ref: "builtin:deep-cuts/real-recharge",
    sourceId: "deep-cuts",
    sourceTitle: "Deep cuts",
    sourceEmoji: "🌊",
    liked: false,
    topic: {
      id: "real-recharge",
      depth: "deep",
      opener:
        "What actually recharges you — not what's supposed to, the real answer?",
      followups: [
        "Why is it so easy to crowd out the thing you already know works?",
        "Does quiet do it, or being around the right people?",
      ],
      tags: ["energy", "honesty"],
    },
  },
];
