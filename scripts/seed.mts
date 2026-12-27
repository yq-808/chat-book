/**
 * Writes a starter notebook into `data/`.
 *
 * The packs below are the app's actual content, kept in a script rather than in
 * `data/` because `data/` is gitignored. Running this gives you something worth
 * opening on day one; editing the JSON afterwards is the point, and re-running
 * will overwrite it (see `--force`).
 *
 * ## Asked once, of nobody in particular
 *
 * These are for a room rather than for one listener — but "for a room" is not
 * the same as "for a party", and the difference is the whole voice of the app.
 *
 * A card that says *everyone go round, smallest wins* has appointed a host and
 * given everybody a turn they now have to take. That plays as a game show, and
 * the person at the table who did not want a turn is the one it costs. The card
 * is supposed to make the room easier, not busier.
 *
 * So an opener is asked ONCE, to the air, and then left alone. Three tests:
 *
 *  1. **Anyone can pick it up.** No shared history with the asker, nothing only
 *     one person could know. "What do you remember about the first time we met?"
 *     is a fine question and a dead card — it seats everybody else as audience.
 *  2. **Anyone can also let it pass.** No "everyone", no "go round", no naming,
 *     no winner. Silence from one person has to be an ordinary thing rather than
 *     a turn they skipped.
 *  3. **It is worth more than one answer.** The good ones keep going on their
 *     own, because the second person has something to add — not because a rule
 *     says they are next.
 *
 * The follow-ups come from the same place. They WIDEN — *anyone else find that?*,
 * *does it go the other way?* — rather than pressing the person who spoke or
 * nominating who is up. In a group the failure mode is one person quietly being
 * cross-examined, and a follow-up is the easiest way to cause it.
 *
 * And they are still sentences you READ ALOUD. A card saying "Travel" leaves you
 * exactly where you started, mid-silence, now also composing a sentence.
 *
 *   pnpm seed            # write anything missing
 *   pnpm seed --force    # overwrite what is there
 */

import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = process.env.DATA_DIR?.trim() || join(import.meta.dirname, "..", "data");
const force = process.argv.includes("--force");

type Depth = "light" | "medium" | "deep";
interface T { id: string; opener: string; followups?: string[]; depth: Depth; tags?: string[] }
interface P { title: string; blurb: string; emoji: string; topics: T[] }

const packs: Record<string, P> = {
  rescue: {
    title: "Rescue",
    blurb: "The room's gone quiet. Ask one of these and let whoever wants it take it.",
    emoji: "🛟",
    topics: [
      { id: "week-thing", depth: "light", opener: "Anything from this week that's still on your mind?", followups: ["Is it the good kind or the other kind?", "Does it usually stay this long?"] },
      { id: "small-good", depth: "light", opener: "Something small that's gone right lately — anyone got one?", followups: ["Would you have noticed it a year ago?", "Anyone else keep track of those?"] },
      { id: "looking-forward", depth: "light", opener: "Anything coming up you're quietly looking forward to?", followups: ["Is it the thing itself or the run-up to it?", "Anyone got nothing, and is that fine?"] },
      { id: "recommend", depth: "light", opener: "Read or watched anything lately that you'd actually recommend?", followups: ["What made it stick?", "Anything you gave up on halfway?"] },
      { id: "learning", depth: "light", opener: "Anyone trying to get better at something at the moment?", followups: ["How's it going, honestly?", "What made you start?"] },
      { id: "free-tuesday", depth: "medium", opener: "A free day with nothing in it — what does yours actually look like?", followups: ["Restful, or does it get away from you?", "When did you last have one?"] },
      { id: "changed-mind", depth: "medium", opener: "Anything you've changed your mind about in the last year or so?", followups: ["What changed it?", "Anyone still on the other side of that?"] },
      { id: "who-lately", depth: "light", opener: "Seen anyone lately you hadn't seen in ages?", followups: ["Was it like it used to be?", "Anyone you're overdue with?"] },
      { id: "annoying", depth: "light", opener: "Is there a small thing that annoys you far more than it should?", followups: ["Any idea why that one?", "Anyone else have the same one?"] },
      { id: "good-at", depth: "medium", opener: "Is there something you're good at that never really comes up?", followups: ["Where did that come from?", "Do you ever get to use it?"] },
      { id: "this-year", depth: "medium", opener: "Has this year gone the way you thought it would?", followups: ["What's been the surprise?", "Anything you'd have bet against?"] },
      { id: "phone-photo", depth: "light", opener: "Last photo you took — what was going on in it?", followups: ["Do you take a lot, or hardly any?", "Anything on there you'd never delete?"] },
    ],
  },

  "warm-ups": {
    title: "Warm-ups",
    blurb: "Low stakes and easy to answer. Fine with people you've only just met.",
    emoji: "🌤",
    topics: [
      { id: "how-here", depth: "light", opener: "How do people here know each other? There's usually a link nobody's heard.", followups: ["Who met most recently?", "Anyone here met through someone who isn't?"] },
      { id: "morning", depth: "light", opener: "Morning or night — which one are you, really?", followups: ["Has that always been true?", "Does your week let you be it?"] },
      { id: "commute", depth: "light", opener: "How do you get to work, and how do you feel about it?", followups: ["Dead time, or good time?", "Would you move to change it?"] },
      { id: "hometown", depth: "light", opener: "Where did you grow up, and would you ever move back?", followups: ["What do people get wrong about it?", "What would you miss?"] },
      { id: "weekend-shape", depth: "light", opener: "What does a good weekend look like for you?", followups: ["When did you last get one?", "What tends to ruin it?"] },
      { id: "coffee-order", depth: "light", opener: "What's your usual order, and how long have you had it?", followups: ["Ever changed it?", "Anyone here order the same thing?"] },
      { id: "first-job", depth: "light", opener: "What was your first job, and how long did you last?", followups: ["Did it teach you anything that stuck?", "Could you do it now?"] },
      { id: "phone-app", depth: "light", opener: "Which app do you open most that you'd rather you didn't?", followups: ["Ever deleted one?", "Does it actually make the day worse?"] },
      { id: "sunday", depth: "light", opener: "What's a Sunday evening like for you?", followups: ["Has it always felt like that?", "Anyone found something that helps?"] },
      { id: "party-trick", depth: "light", opener: "Anyone got a useless talent? No pressure to prove it.", followups: ["Where did you pick it up?", "Has it ever once been useful?"] },
    ],
  },

  "right-now": {
    title: "Right now",
    blurb: "What people are actually up to this month, rather than in general.",
    emoji: "📅",
    topics: [
      { id: "occupying", depth: "medium", opener: "What's taking up most of your head at the moment?", followups: ["Is it something you chose?", "Will it still be there in a month?"] },
      { id: "decision", depth: "medium", opener: "Anyone in the middle of deciding something?", followups: ["What would make it obvious?", "Actually stuck, or just waiting?"] },
      { id: "busy-real", depth: "medium", opener: "Are you busy at the moment, or the kind of busy where nothing happens?", followups: ["Which do you prefer?", "When did it last go quiet?"] },
      { id: "home", depth: "light", opener: "How's the flat or house situation?", followups: ["One thing you'd change?", "Would you move if it were easy?"] },
      { id: "sleep", depth: "light", opener: "How are people sleeping at the moment?", followups: ["Falling asleep, or staying asleep?", "Has anything ever helped?"] },
      { id: "unfinished", depth: "medium", opener: "Anything you started this year and quietly stopped?", followups: ["Would you pick it up again?", "Was stopping the right call?"] },
      { id: "spending", depth: "light", opener: "Best thing you've bought this year? And the worst?", followups: ["Was the good one a surprise?", "Anything you keep meaning to buy?"] },
      { id: "people-see", depth: "medium", opener: "Who are you seeing a lot of lately, and is that on purpose?", followups: ["Anyone you've drifted from without meaning to?", "Would it be easy to fix?"] },
      { id: "plan-next", depth: "light", opener: "What's the next thing in your calendar that isn't work?", followups: ["Whose idea was it?", "Looking forward to it, or not really?"] },
    ],
  },

  "memory-lane": {
    title: "Memory lane",
    blurb: "Old ground, gently. Better late in an evening than over lunch.",
    emoji: "📼",
    topics: [
      { id: "nineteen", depth: "light", opener: "What were you like at nineteen?", followups: ["What's still true?", "Would that person be surprised by now?"] },
      { id: "teenage-bedroom", depth: "light", opener: "What was on your bedroom wall at fifteen?", followups: ["Would you defend it?", "What replaced it?"] },
      { id: "near-miss", depth: "medium", opener: "Is there a job, a place or a person you almost went with?", followups: ["Do you think about it?", "What decided it, in the end?"] },
      { id: "best-year", depth: "medium", opener: "Is there a year of your life you'd live again exactly as it was?", followups: ["What made it that one?", "Did you know at the time?"] },
      { id: "old-friend", depth: "medium", opener: "Anyone you were close to and completely lost touch with?", followups: ["A falling out, or just drift?", "Could you message them tomorrow?"] },
      { id: "taught-you", depth: "deep", opener: "Is there someone who taught you something you still use every day?", followups: ["Do they know that?", "Was it deliberate on their part?"] },
      { id: "first-money", depth: "light", opener: "First thing you bought with your own money?", followups: ["Do you still have it?", "Was it worth it?"] },
      { id: "school-wrong", depth: "medium", opener: "Did school get you about right, or completely wrong?", followups: ["Was there anyone there who got it?", "Did it take long to shake off?"] },
      { id: "longest-known", depth: "medium", opener: "The person you've known longest — how did the two of you meet?", followups: ["What was the first impression?", "Was it right?"] },
    ],
  },

  hypotheticals: {
    title: "Hypotheticals",
    blurb: "Nothing at stake, so nobody has to be careful. Good for a flat moment.",
    emoji: "🎲",
    topics: [
      { id: "one-skill", depth: "light", opener: "One skill in your head overnight, no work involved. What is it?", followups: ["Useful, or just fun?", "Would you actually use it?"] },
      { id: "dinner-three", depth: "light", opener: "One more chair at this table tonight, anyone at all. Who's in it?", followups: ["Would they enjoy the evening?", "What would you ask them?"] },
      { id: "year-anywhere", depth: "light", opener: "A year anywhere in the world, paid for. Where?", followups: ["Alone, or with people?", "Would you come back early?"] },
      { id: "delete-invention", depth: "light", opener: "You can un-invent one thing. What goes?", followups: ["What breaks if it does?", "Would we be happier?"] },
      { id: "witness", depth: "light", opener: "One hour of history, watched from the corner of the room. Which hour?", followups: ["Would you tell anyone what you saw?", "Would it change anything?"] },
      { id: "run-thing", depth: "light", opener: "If you had to run one small business forever, what would it be?", followups: ["Would you be any good at it?", "Would you still like it after a year?"] },
      { id: "stranded", depth: "light", opener: "A week somewhere with no phone and nothing to do. Appealing or awful?", followups: ["What would you miss first?", "Ever come close to it?"] },
      { id: "swap-day", depth: "light", opener: "Whose job would you want to try for a day? Anyone's, any job.", followups: ["Would you be terrible at it?", "What would you want to know first?"] },
      { id: "last-meal", depth: "light", opener: "Last meal — the real answer, not the impressive one.", followups: ["Where are you eating it?", "Is it something you actually eat?"] },
      { id: "letter", depth: "medium", opener: "A letter turns up from ten years ahead. Would you open it?", followups: ["What would you want it to say?", "What would you rather not know?"] },
    ],
  },

  opinions: {
    title: "Opinions",
    blurb: "Cheerful disagreement — the thing a group does better than a pair.",
    emoji: "🔥",
    topics: [
      { id: "overrated", depth: "light", opener: "Anything everyone seems to love that you just don't?", followups: ["When did you decide that?", "Anyone want to defend it?"] },
      { id: "hill", depth: "medium", opener: "Got a hill you'd die on that doesn't matter at all?", followups: ["How long have you held it?", "Has anyone ever agreed with you?"] },
      { id: "advice-bad", depth: "medium", opener: "Is there a piece of standard advice you think is just wrong?", followups: ["Were you ever given it?", "What would you say instead?"] },
      { id: "worth-money", depth: "light", opener: "What's worth paying more for than people think? And what isn't?", followups: ["When did you work that out?", "Anyone here disagree?"] },
      { id: "rules", depth: "light", opener: "Do you have a rule you follow that nobody asked you to?", followups: ["Where did it come from?", "Ever broken it?"] },
      { id: "split", depth: "light", opener: "Something trivial that people are strangely divided about — got one?", followups: ["Which side are you on?", "Anyone here on the other side?"] },
      { id: "future-wrong", depth: "medium", opener: "What will we look back on in twenty years and wince at?", followups: ["Are we all part of it?", "What's the version of that from twenty years ago?"] },
      { id: "quit", depth: "medium", opener: "Is there something you think more people should just quit?", followups: ["Did you quit it?", "What's hard about stopping?"] },
      { id: "compliment", depth: "medium", opener: "What's the best compliment someone could give you?", followups: ["Has anyone ever said it?", "Is there one that annoys you?"] },
    ],
  },

  "work-life": {
    title: "Work",
    blurb: "For a table where nobody quite knows what the others do all day.",
    emoji: "💼",
    topics: [
      { id: "explain-job", depth: "light", opener: "What do you actually do all day? Not the job title — the day.", followups: ["Which part would you cut?", "Is it what you thought it would be?"] },
      { id: "good-day", depth: "light", opener: "What does a genuinely good day at work look like?", followups: ["How often do you get one?", "What makes the bad ones bad?"] },
      { id: "best-boss", depth: "medium", opener: "Best person you've worked for — what did they do differently?", followups: ["Ever tried doing it yourself?", "Did you tell them?"] },
      { id: "leave-if", depth: "medium", opener: "What would have to happen for you to leave?", followups: ["Is any of that close?", "Where would you go?"] },
      { id: "proud-work", depth: "medium", opener: "Is there a piece of work you're properly proud of?", followups: ["Did anyone notice at the time?", "Could you do it again?"] },
      { id: "other-life", depth: "medium", opener: "If you'd taken a different path, what would you be doing now?", followups: ["Better, or just different?", "Is it too late?"] },
      { id: "learned-hard", depth: "medium", opener: "What have you learned the hard way that you'd tell someone starting out?", followups: ["Did anyone warn you?", "What are you still learning the hard way?"] },
    ],
  },

  "deep-cuts": {
    title: "Deep cuts",
    blurb: "For a late hour and people who trust each other. Not a work lunch.",
    emoji: "🌊",
    topics: [
      { id: "proud-quiet", depth: "deep", opener: "Is there something you're proud of that nobody would think to congratulate you for?", followups: ["What did it take?", "Does anyone know about it?"] },
      { id: "afraid", depth: "deep", opener: "Anything you're quietly worried about at the moment?", followups: ["How long has it been there?", "What would make it smaller?"] },
      { id: "who-become", depth: "deep", opener: "Are you becoming the person you thought you'd be?", followups: ["Where's the gap?", "Is the gap a problem, or a relief?"] },
      { id: "forgive", depth: "deep", opener: "Is there someone you'd like to be on better terms with?", followups: ["What's actually in the way?", "What would the first message say?"] },
      { id: "enough", depth: "deep", opener: "What would 'enough' look like — the point where you'd stop pushing?", followups: ["Has that moved over the years?", "Do you believe you'd stop?"] },
      { id: "hardest-year", depth: "deep", opener: "Is there a year you'd never want to repeat? What got you through it?", followups: ["Who was around?", "What do you know now that you didn't then?"] },
      { id: "regret-small", depth: "deep", opener: "Is there a small regret that's stayed with you far longer than it should have?", followups: ["Could it still be fixed?", "Why that one, and not a bigger one?"] },
      { id: "seen", depth: "deep", opener: "Who in your life sees you most accurately?", followups: ["Do they know that?", "Is it comfortable, being seen that clearly?"] },
      { id: "ten-years", depth: "deep", opener: "What do you want life to look like in ten years — the real answer?", followups: ["What's the first move?", "What's stopping the first move?"] },
    ],
  },
};

async function writeIfAbsent(dir: string, id: string, body: unknown): Promise<boolean> {
  const path = join(ROOT, dir, `${id}.json`);
  if (!force) {
    const existing = await readdir(join(ROOT, dir)).catch(() => [] as string[]);
    if (existing.includes(`${id}.json`)) return false;
  }
  await writeFile(path, JSON.stringify(body, null, 2) + "\n", "utf8");
  return true;
}

await mkdir(join(ROOT, "packs"), { recursive: true });

let written = 0;
let skipped = 0;
for (const [id, pack] of Object.entries(packs)) {
  (await writeIfAbsent("packs", id, pack)) ? written++ : skipped++;
}

const topics = Object.values(packs).reduce((n, p) => n + p.topics.length, 0);
console.log(
  `\n  Seeded ${written} file(s) into data/packs` +
    (skipped ? ` (${skipped} already there — use --force to overwrite)` : "") +
    `\n  ${Object.keys(packs).length} packs · ${topics} topics` +
    "\n\n  Next: pnpm dev:api  +  pnpm dev   — then open http://localhost:5173\n"
);
