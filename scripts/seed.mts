/**
 * Writes a starter notebook into `data/`.
 *
 * The packs below are the app's actual content, kept in a script rather than in
 * `data/` because `data/` is gitignored — it is your notebook, with your
 * people's names in it, and it should not be in a repository. Running this gives
 * you something worth opening on day one; editing the JSON afterwards is the
 * point, and re-running will overwrite it (see `--force`).
 *
 * Every opener here is written to be READ ALOUD. That is the constraint that
 * shaped all of them: a card saying "Travel" leaves you exactly where you
 * started, mid-silence, now also composing a sentence. A card saying "What's the
 * last place you went that you'd actually go back to?" is a thing you can just
 * say.
 *
 *   pnpm seed            # write anything missing
 *   pnpm seed --force    # overwrite what is there
 *   pnpm seed --no-friends
 */

import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "data");
const force = process.argv.includes("--force");
const withFriends = !process.argv.includes("--no-friends");

type Depth = "light" | "medium" | "deep";
interface T { id: string; opener: string; followups?: string[]; depth: Depth; tags?: string[] }
interface P { title: string; blurb: string; emoji: string; topics: T[] }

const packs: Record<string, P> = {
  rescue: {
    title: "Rescue",
    blurb: "The room just went quiet. Say one of these.",
    emoji: "🛟",
    topics: [
      { id: "week-thing", depth: "light", opener: "What's one thing that happened this week that you're still thinking about?", followups: ["Good thinking-about or bad thinking-about?", "Have you told anyone else yet?"] },
      { id: "small-good", depth: "light", opener: "What's the smallest thing that's made you happy recently?", followups: ["Is that a regular thing or a one-off?", "When did you first notice you liked it?"] },
      { id: "looking-forward", depth: "light", opener: "What's the next thing you're actually looking forward to?", followups: ["How long have you been waiting for it?", "What would make it go badly?"] },
      { id: "recommend", depth: "light", opener: "What have you watched or read lately that you'd recommend to someone else?", followups: ["Who did you have in mind when you said that?", "What's the last thing you gave up on halfway?"] },
      { id: "learning", depth: "light", opener: "Is there anything you're trying to get better at at the moment?", followups: ["What made you start?", "What's the annoying part?"] },
      { id: "money-time", depth: "medium", opener: "If you had a free Tuesday with nothing you had to do, what would actually happen?", followups: ["Is that what happens on the free days you do get?", "What stops it?"] },
      { id: "changed-mind", depth: "medium", opener: "What's something you've changed your mind about in the last year or two?", followups: ["What changed it?", "Did anyone notice?"] },
      { id: "who-lately", depth: "light", opener: "Who have you seen lately that you hadn't seen in ages?", followups: ["How was it — same as before, or different?", "Who's the next one on that list?"] },
      { id: "annoying", depth: "light", opener: "What's a minor thing that annoys you far more than it should?", followups: ["How long has that one been going?", "Does anyone else in your life share it?"] },
      { id: "good-at", depth: "medium", opener: "What are you unusually good at that never comes up?", followups: ["How did you get good at it?", "Would you want it to come up more?"] },
      { id: "this-year", depth: "medium", opener: "Has this year gone how you expected it to?", followups: ["What's the bit you didn't see coming?", "What would you tell yourself in January?"] },
      { id: "phone-photo", depth: "light", opener: "What's the last photo you took on your phone? No cheating.", followups: ["Why that?", "What's the last one you actually sent to someone?"] },
    ],
  },

  "warm-ups": {
    title: "Warm-ups",
    blurb: "Low stakes. Works with anyone, including someone you met ten minutes ago.",
    emoji: "🌤",
    topics: [
      { id: "how-here", depth: "light", opener: "How did you two end up knowing each other?", followups: ["What was the first impression?", "Has that turned out to be right?"] },
      { id: "morning", depth: "light", opener: "Are you a morning person, honestly?", followups: ["Were you always?", "What's your actual first hour like?"] },
      { id: "commute", depth: "light", opener: "What's your journey here like day to day?", followups: ["Would you move to fix it?", "What do you do with that time?"] },
      { id: "hometown", depth: "light", opener: "Where did you grow up, and would you go back?", followups: ["What would you miss if you did?", "What do people get wrong about it?"] },
      { id: "weekend-shape", depth: "light", opener: "What does a good weekend look like for you?", followups: ["When did you last have one?", "What ruins it?"] },
      { id: "coffee-order", depth: "light", opener: "What's your order, and how long have you had it?", followups: ["What did you drink before that?", "Have you ever been talked out of it?"] },
      { id: "first-job", depth: "light", opener: "What was your first ever job?", followups: ["What did it teach you that stuck?", "Would you last a week at it now?"] },
      { id: "phone-app", depth: "light", opener: "Which app do you open most that you're not proud of?", followups: ["Have you ever deleted it?", "What replaced the time when you did?"] },
      { id: "sunday", depth: "light", opener: "What's your Sunday evening like?", followups: ["Is that a dread thing or a nice thing?", "What would fix it?"] },
      { id: "who-texts", depth: "light", opener: "Who's the person you text most?", followups: ["What's it usually about?", "When did that start?"] },
    ],
  },

  "right-now": {
    title: "Right now",
    blurb: "What's actually going on with them this month, rather than in general.",
    emoji: "📅",
    topics: [
      { id: "occupying", depth: "medium", opener: "What's taking up most of your head right now?", followups: ["Is it the thing you'd want to be thinking about?", "When does it end?"] },
      { id: "decision", depth: "medium", opener: "Is there anything you're trying to decide at the moment?", followups: ["What's the case for each side?", "What would make it obvious?"] },
      { id: "busy-real", depth: "medium", opener: "Is it actually busy, or is it the kind of busy where nothing's happening?", followups: ["Which do you prefer?", "When was it last the other one?"] },
      { id: "home", depth: "light", opener: "How's the flat / house situation?", followups: ["Anything you're trying to change about it?", "What's the bit you like most?"] },
      { id: "body", depth: "light", opener: "How's your sleep been lately?", followups: ["What changed it?", "What actually works for you?"] },
      { id: "unfinished", depth: "medium", opener: "What's something you started this year and haven't finished?", followups: ["Do you want to finish it?", "What would it take?"] },
      { id: "spending", depth: "light", opener: "What's the best thing you've bought this year?", followups: ["What's the worst?", "Was it a considered thing or an impulse?"] },
      { id: "people-see", depth: "medium", opener: "Who are you seeing a lot of lately?", followups: ["Is that on purpose?", "Anyone you've drifted from that you'd rather not have?"] },
      { id: "plan-next", depth: "light", opener: "What's the next thing in your calendar that isn't work?", followups: ["Whose idea was it?", "Are you actually going to go?"] },
    ],
  },

  "memory-lane": {
    title: "Memory lane",
    blurb: "For people you have history with. Best when there's a lull and a drink.",
    emoji: "📼",
    topics: [
      { id: "first-met", depth: "medium", opener: "What do you remember about the first time we met?", followups: ["What did you think of me?", "What would you tell that version of you?"] },
      { id: "phase", depth: "light", opener: "What phase were you in at nineteen that you'd rather not revisit?", followups: ["Who else was in it with you?", "Is any of it still in there?"] },
      { id: "teenage-bedroom", depth: "light", opener: "What was on your bedroom wall at fifteen?", followups: ["Would you defend it now?", "What replaced it?"] },
      { id: "near-miss", depth: "medium", opener: "What's a near miss you think about — a job, a place, a person you almost went with?", followups: ["Do you think the other version is happier?", "What decided it?"] },
      { id: "best-year", depth: "medium", opener: "Which year of your life would you live again exactly as it was?", followups: ["What made it that one?", "Which one would you skip?"] },
      { id: "old-friend", depth: "medium", opener: "Who's someone you were close to who you've completely lost touch with?", followups: ["What happened — a falling out or just drift?", "Would you message them?"] },
      { id: "taught-you", depth: "deep", opener: "Who taught you something you still use every day?", followups: ["Do they know?", "What would you say to them now?"] },
      { id: "first-money", depth: "light", opener: "What's the first thing you ever bought with your own money?", followups: ["Do you still have it?", "What was the second?"] },
      { id: "school-wrong", depth: "medium", opener: "What did school get completely wrong about you?", followups: ["When did that become obvious?", "Did anyone there get it right?"] },
    ],
  },

  hypotheticals: {
    title: "Hypotheticals",
    blurb: "Silly enough to rescue a flat moment, and they always run longer than you expect.",
    emoji: "🎲",
    topics: [
      { id: "one-skill", depth: "light", opener: "You get one skill downloaded into your head overnight. What is it?", followups: ["What would you actually do with it in week one?", "What's the one you'd never pick?"] },
      { id: "dinner-three", depth: "light", opener: "Three people, alive or dead, at dinner. Who, and who's doing the talking?", followups: ["Who'd be a disappointment in person?", "What's on the menu?"] },
      { id: "year-anywhere", depth: "light", opener: "A year anywhere in the world, expenses covered. Where, and doing what?", followups: ["Would you go alone?", "Would you come back?"] },
      { id: "delete-invention", depth: "light", opener: "You can un-invent one thing. What goes?", followups: ["What breaks if you do?", "What's the one you'd defend hardest?"] },
      { id: "witness", depth: "light", opener: "You can watch one hour of history from the corner of the room. Which hour?", followups: ["Would you want to know how it ends first?", "Would you tell anyone what you saw?"] },
      { id: "run-thing", depth: "light", opener: "You have to run one business for the rest of your life. Which one?", followups: ["Would you be good at it?", "What's the part you'd hate?"] },
      { id: "letter", depth: "medium", opener: "A letter arrives from you, ten years from now. What's the first line?", followups: ["What are you hoping it doesn't say?", "Would you open it?"] },
      { id: "swap-day", depth: "light", opener: "You swap lives with someone for a day. Who's low-risk and who's a terrible idea?", followups: ["What would they make of yours?", "What would you break?"] },
      { id: "last-meal", depth: "light", opener: "Last meal. Be honest — is it the impressive answer or the real one?", followups: ["Who's cooking it?", "Who's at the table?"] },
    ],
  },

  "deep-cuts": {
    title: "Deep cuts",
    blurb: "For a late hour and a person you trust. Don't open this at a work lunch.",
    emoji: "🌊",
    topics: [
      { id: "proud-quiet", depth: "deep", opener: "What are you proud of that nobody would think to congratulate you for?", followups: ["Who would understand it if you explained?", "What did it cost?"] },
      { id: "afraid", depth: "deep", opener: "What's something you're quietly afraid of at the moment?", followups: ["How long has it been there?", "What would make it smaller?"] },
      { id: "who-become", depth: "deep", opener: "Are you becoming the person you thought you'd be?", followups: ["Where's the gap?", "Is the gap a problem or a relief?"] },
      { id: "forgive", depth: "deep", opener: "Is there anyone you'd like to be on better terms with?", followups: ["What's actually in the way?", "What would the first message say?"] },
      { id: "enough", depth: "deep", opener: "What would 'enough' look like for you — the point where you'd stop pushing?", followups: ["Do you believe you'd stop?", "Has that number moved?"] },
      { id: "hardest-year", depth: "deep", opener: "What's the hardest year you've had, and what got you out of it?", followups: ["Who was there?", "What do you know now that you didn't then?"] },
      { id: "regret-small", depth: "deep", opener: "What's a small regret that's stayed with you far longer than it should?", followups: ["Could it still be fixed?", "Why that one and not a bigger one?"] },
      { id: "seen", depth: "deep", opener: "Who in your life sees you most accurately?", followups: ["Do you like being seen that clearly?", "Who do you see that clearly?"] },
      { id: "ten-years", depth: "deep", opener: "What do you want your life to look like in ten years — really, not the tidy answer?", followups: ["What's the first move?", "What's stopping the first move?"] },
    ],
  },

  opinions: {
    title: "Opinions",
    blurb: "Cheerful disagreement. Best with someone who enjoys being wrong out loud.",
    emoji: "🔥",
    topics: [
      { id: "overrated", depth: "light", opener: "What's the most overrated thing that everyone else seems to love?", followups: ["Have you given it a fair go?", "What's the underrated opposite?"] },
      { id: "hill", depth: "medium", opener: "What's a hill you'd genuinely die on that doesn't matter at all?", followups: ["Who's the last person you argued it with?", "Did you win?"] },
      { id: "advice-bad", depth: "medium", opener: "What's a piece of standard advice you think is just wrong?", followups: ["Who gave it to you?", "What would you say instead?"] },
      { id: "worth-money", depth: "light", opener: "What's worth paying far more for than people do?", followups: ["What's not worth paying for at all?", "When did you work that out?"] },
      { id: "rules", depth: "light", opener: "What's a rule you follow that nobody asked you to?", followups: ["Where did it come from?", "Have you ever broken it?"] },
      { id: "future-wrong", depth: "medium", opener: "What do you think we'll look back on in twenty years and wince at?", followups: ["Are you part of it?", "What's the version of that from twenty years ago?"] },
      { id: "compliment", depth: "medium", opener: "What's the best compliment someone could give you?", followups: ["Has anyone ever given it?", "What's the one that would annoy you?"] },
      { id: "quit", depth: "medium", opener: "What should more people quit?", followups: ["Have you quit it?", "What made you?"] },
    ],
  },

  "work-life": {
    title: "Work",
    blurb: "Colleagues, and friends whose job you've never really understood.",
    emoji: "💼",
    topics: [
      { id: "explain-job", depth: "light", opener: "What do you actually do all day? Not the job title — the day.", followups: ["Which part would surprise people?", "Which part would you cut?"] },
      { id: "good-day", depth: "light", opener: "What does a genuinely good day at work look like for you?", followups: ["How often do you get one?", "What makes the bad ones bad?"] },
      { id: "best-boss", depth: "medium", opener: "Who's the best person you've ever worked for, and what did they do differently?", followups: ["Have you tried doing it?", "Who was the worst — no names needed?"] },
      { id: "leave-if", depth: "medium", opener: "What would have to happen for you to leave?", followups: ["How close is that?", "Where would you go?"] },
      { id: "proud-work", depth: "medium", opener: "What's the piece of work you're proudest of?", followups: ["Did anyone notice at the time?", "Could you do it again?"] },
      { id: "other-life", depth: "medium", opener: "If you'd taken a completely different path, what would you be doing?", followups: ["Do you ever look it up?", "Is it too late?"] },
      { id: "learned-hard", depth: "medium", opener: "What have you learned the hard way that you'd tell someone starting out?", followups: ["Who told you, and did you listen?", "What are you still learning the hard way?"] },
    ],
  },
};

const friends: Record<string, unknown> = {
  sam: {
    name: "Sam",
    emoji: "🎧",
    note: "Sample entry — replace with someone real. Flatmate 2019–22, now two hours away.",
    packs: ["memory-lane", "deep-cuts", "hypotheticals", "rescue"],
    avoid: ["The old flat's deposit — still unresolved, still annoying"],
    topics: [
      { id: "the-move", depth: "medium", opener: "How's the new place settling in — is it starting to feel like yours?", followups: ["What's still in boxes?", "Do you regret the area?"] },
      { id: "band", depth: "light", opener: "Are you still playing? You said you'd found people.", followups: ["Have you played anywhere yet?", "What are you working on?"] },
      { id: "the-sister", depth: "medium", opener: "How's your sister doing after everything last year?", followups: ["Are you two talking more now?", "How are your parents with it?"] },
      { id: "old-flat", depth: "light", opener: "Do you ever miss the old flat, or absolutely not?", followups: ["What's the thing you'd take back?", "Would you live with anyone again?"] },
    ],
  },
  alex: {
    name: "Alex",
    emoji: "🧗",
    note: "Sample entry — replace with someone real. Sits two desks over; we mostly talk about work and shouldn't.",
    packs: ["warm-ups", "opinions", "hypotheticals", "right-now"],
    avoid: ["Promotion round — they were passed over in March"],
    topics: [
      { id: "climbing", depth: "light", opener: "Are you still going climbing on Thursdays?", followups: ["Have you moved up a grade?", "Who do you go with?"] },
      { id: "the-course", depth: "medium", opener: "How's the evening course going — is it what you hoped?", followups: ["Would you recommend it?", "What's it leading to?"] },
      { id: "weekend-away", depth: "light", opener: "Did the weekend away actually happen in the end?", followups: ["Where did you get to?", "What's next on the list?"] },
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
await mkdir(join(ROOT, "friends"), { recursive: true });

let written = 0;
let skipped = 0;
for (const [id, pack] of Object.entries(packs)) {
  (await writeIfAbsent("packs", id, pack)) ? written++ : skipped++;
}
if (withFriends) {
  for (const [id, friend] of Object.entries(friends)) {
    (await writeIfAbsent("friends", id, friend)) ? written++ : skipped++;
  }
}

const topics = Object.values(packs).reduce((n, p) => n + p.topics.length, 0);
console.log(
  `\n  Seeded ${written} file(s) into data/` +
    (skipped ? ` (${skipped} already there — use --force to overwrite)` : "") +
    `\n  ${Object.keys(packs).length} packs · ${topics} topics` +
    (withFriends ? ` · ${Object.keys(friends).length} sample people (replace them)` : "") +
    "\n\n  Next: pnpm dev:api  +  pnpm dev   — then open http://localhost:5173\n"
);
