/**
 * Writes a starter notebook into `data/`.
 *
 * The packs below are the app's actual content, kept in a script rather than in
 * `data/` because `data/` is gitignored. Running this gives you something worth
 * opening on day one; editing the JSON afterwards is the point, and re-running
 * will overwrite it (see `--force`).
 *
 * ## Every opener here is written for a TABLE
 *
 * Not for one listener. That is the constraint that shaped all of them, and it
 * is stricter than it sounds — most "conversation starters" are interview
 * questions, and an interview question asked in a group of five leaves four
 * people watching one person answer.
 *
 * So each opener has to pass three tests:
 *
 *  1. **Anyone can go first.** No shared history with the asker, nothing only
 *     one person could know. "What do you remember about the first time we met?"
 *     is a fine question and a dead card — it seats everybody else as audience.
 *  2. **Everyone has an answer.** The best ones go round the table on their own,
 *     without anyone having to run it.
 *  3. **The answers are worth hearing side by side.** Comparison is what a group
 *     can do that a pair cannot: whose is smallest, who disagrees, who is lying.
 *
 * The follow-ups follow from the same thing. In a group the failure mode is one
 * person being cross-examined, so most of these PASS THE QUESTION ON — "who's
 * got a better one", "who here disagrees" — rather than digging further into the
 * first answer.
 *
 * And they are still sentences you READ ALOUD. A card saying "Travel" leaves you
 * exactly where you started, mid-silence, now also composing a sentence.
 *
 *   pnpm seed            # write anything missing
 *   pnpm seed --force    # overwrite what is there
 */

import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "data");
const force = process.argv.includes("--force");

type Depth = "light" | "medium" | "deep";
interface T { id: string; opener: string; followups?: string[]; depth: Depth; tags?: string[] }
interface P { title: string; blurb: string; emoji: string; topics: T[] }

const packs: Record<string, P> = {
  rescue: {
    title: "Rescue",
    blurb: "The table just went quiet. Say one of these and let it go round.",
    emoji: "🛟",
    topics: [
      { id: "week-thing", depth: "light", opener: "One thing from this week you're still thinking about — everyone gets a go.", followups: ["Whose is the good kind of still-thinking-about?", "Who hasn't told anyone else yet?"] },
      { id: "small-good", depth: "light", opener: "Smallest thing that's made you happy this week. Smallest wins.", followups: ["Can anyone go smaller?", "Whose is the most embarrassing?"] },
      { id: "looking-forward", depth: "light", opener: "What's everyone actually looking forward to? Not the polite answer.", followups: ["Whose is soonest?", "Who's got nothing, and is that fine?"] },
      { id: "recommend", depth: "light", opener: "What have you each watched or read lately that you'd make the rest of us sit through?", followups: ["Who here has already seen it?", "What did everyone give up on halfway?"] },
      { id: "learning", depth: "light", opener: "What's everyone trying to get better at at the moment?", followups: ["Who started most recently?", "Which of these would the rest of us be worst at?"] },
      { id: "free-tuesday", depth: "medium", opener: "A free Tuesday, nothing you have to do. What does each of you actually end up doing?", followups: ["Whose sounds best?", "Who'd waste it and know they were wasting it?"] },
      { id: "changed-mind", depth: "medium", opener: "Something each of you has changed your mind about in the last year or two.", followups: ["What changed it?", "Is anyone here still on the old side of that?"] },
      { id: "who-lately", depth: "light", opener: "Who have you each seen lately that you hadn't seen in ages?", followups: ["Same as before, or different?", "Who's overdue at this table?"] },
      { id: "annoying", depth: "light", opener: "A small thing that annoys each of you far more than it should.", followups: ["Who's got the pettiest?", "Does anyone here do that exact thing?"] },
      { id: "good-at", depth: "medium", opener: "What's everyone unusually good at that never comes up?", followups: ["Who at this table would you back in a crisis?", "Does anyone want to prove it?"] },
      { id: "this-year", depth: "medium", opener: "Has this year gone the way any of you expected it to?", followups: ["Who called it?", "What did nobody see coming?"] },
      { id: "phone-photo", depth: "light", opener: "Last photo on your phone. Everyone, no cheating, no scrolling first.", followups: ["Whose needs the most explaining?", "Who's got the best one they'd forgotten about?"] },
    ],
  },

  "warm-ups": {
    title: "Warm-ups",
    blurb: "Low stakes. Works with a table where half of you have just met.",
    emoji: "🌤",
    topics: [
      { id: "how-here", depth: "light", opener: "How does everyone here know everyone else? Someone start the map.", followups: ["Who's newest to this group?", "Who introduced who?"] },
      { id: "morning", depth: "light", opener: "Morning people and night people. Everyone declare, honestly.", followups: ["Has anyone changed sides?", "Whose day starts earliest?"] },
      { id: "commute", depth: "light", opener: "What's everyone's journey to work like — and who's got it worst?", followups: ["Would anyone move to fix it?", "What do you do with that time?"] },
      { id: "hometown", depth: "light", opener: "Where did everyone grow up, and who would move back?", followups: ["What would you miss?", "What do people get wrong about it?"] },
      { id: "weekend-shape", depth: "light", opener: "What does a good weekend look like for each of you?", followups: ["Who had one most recently?", "What ruins it?"] },
      { id: "coffee-order", depth: "light", opener: "Everyone's usual order, and how long you've had it.", followups: ["Whose is the most annoying to say out loud?", "Who's changed theirs, and why?"] },
      { id: "first-job", depth: "light", opener: "First job each — go round. Worst one wins.", followups: ["Who lasted the shortest?", "What did it teach you that stuck?"] },
      { id: "phone-app", depth: "light", opener: "Which app does everyone open most that they're not proud of?", followups: ["Who's deleted one and survived?", "Whose screen time would shock the table?"] },
      { id: "sunday", depth: "light", opener: "What's everyone's Sunday evening actually like?", followups: ["Who dreads it most?", "Has anyone found the fix?"] },
      { id: "party-trick", depth: "light", opener: "Everyone name a party trick or a useless talent. Someone has to go first.", followups: ["Who's exaggerating?", "Who can prove it right now?"] },
    ],
  },

  "right-now": {
    title: "Right now",
    blurb: "What everyone's actually up to this month, rather than in general.",
    emoji: "📅",
    topics: [
      { id: "occupying", depth: "medium", opener: "What's taking up most of everyone's head right now?", followups: ["Whose is the heaviest?", "Is anyone thinking about nothing, and how?"] },
      { id: "decision", depth: "medium", opener: "Is anyone here trying to decide something? Put it to the table.", followups: ["What would make it obvious?", "Who's the worst person here to ask?"] },
      { id: "busy-real", depth: "medium", opener: "Is everyone actually busy, or the kind of busy where nothing's happening?", followups: ["Which do you prefer?", "Who here is genuinely not busy?"] },
      { id: "home", depth: "light", opener: "How's everyone's flat or house situation?", followups: ["Who's moving next?", "What's the one thing you'd change?"] },
      { id: "sleep", depth: "light", opener: "How's everyone sleeping? Honestly.", followups: ["Who's got a trick that works?", "Who's the worst offender here?"] },
      { id: "unfinished", depth: "medium", opener: "What did each of you start this year and not finish?", followups: ["Who's closest to finishing?", "Whose is never getting finished?"] },
      { id: "spending", depth: "light", opener: "Best thing anyone's bought this year. Then the worst.", followups: ["Who's got the biggest regret?", "Whose was an impulse?"] },
      { id: "people-see", depth: "medium", opener: "Who is everyone seeing a lot of lately, and is that on purpose?", followups: ["Who have you drifted from?", "Anyone here you'd see more of?"] },
      { id: "plan-next", depth: "light", opener: "Next thing in everyone's calendar that isn't work.", followups: ["Whose idea was it?", "Who's going to cancel?"] },
    ],
  },

  "memory-lane": {
    title: "Memory lane",
    blurb: "Everyone's own past, out loud and side by side. Best with a drink.",
    emoji: "📼",
    topics: [
      { id: "nineteen", depth: "light", opener: "What was everyone like at nineteen? Be honest, someone here can check.", followups: ["Who's changed the most?", "Who's changed the least?"] },
      { id: "teenage-bedroom", depth: "light", opener: "What was on everyone's bedroom wall at fifteen?", followups: ["Who'd still defend theirs?", "What replaced it?"] },
      { id: "near-miss", depth: "medium", opener: "Everyone's near miss — the job, the place, the person you almost went with.", followups: ["Whose other life sounds best?", "What decided it, in the end?"] },
      { id: "best-year", depth: "medium", opener: "Which year of your life would each of you live again exactly as it was?", followups: ["Who picked a recent one?", "Which year would you skip?"] },
      { id: "old-friend", depth: "medium", opener: "Someone each of you was close to and completely lost touch with.", followups: ["Falling out, or just drift?", "Who's going to message them tonight?"] },
      { id: "taught-you", depth: "deep", opener: "Who taught each of you something you still use every day?", followups: ["Do they know?", "Whose is a teacher, and whose is a stranger?"] },
      { id: "first-money", depth: "light", opener: "First thing everyone bought with their own money.", followups: ["Who still has it?", "Whose was the worst purchase?"] },
      { id: "school-wrong", depth: "medium", opener: "What did school get completely wrong about each of you?", followups: ["Who peaked there?", "Did anyone there get it right?"] },
      { id: "longest-known", depth: "medium", opener: "How did each of you meet the person you've known longest?", followups: ["What was the first impression?", "Was it right?"] },
    ],
  },

  hypotheticals: {
    title: "Hypotheticals",
    blurb: "Silly enough to rescue a flat moment, and they go round the table twice.",
    emoji: "🎲",
    topics: [
      { id: "one-skill", depth: "light", opener: "One skill downloaded into your head overnight. Everyone pick.", followups: ["Whose is the most useful?", "Who picked something purely selfish?"] },
      { id: "dinner-three", depth: "light", opener: "One extra chair at this table tonight, anyone alive or dead. Everyone name theirs.", followups: ["Whose guest would ruin the evening?", "Who'd be a disappointment in person?"] },
      { id: "year-anywhere", depth: "light", opener: "A year anywhere in the world, paid for. Where's everyone going?", followups: ["Who'd come back early?", "Who's going alone?"] },
      { id: "delete-invention", depth: "light", opener: "Everyone un-invents one thing. What goes?", followups: ["Whose choice breaks the most?", "Who'd defend theirs hardest?"] },
      { id: "witness", depth: "light", opener: "One hour of history each, watched from the corner of the room. Which hour?", followups: ["Whose would you want to watch too?", "Would you tell anyone what you saw?"] },
      { id: "run-thing", depth: "light", opener: "Everyone has to run one business for the rest of their life. Which one?", followups: ["Who'd actually be good at it?", "Whose would you put money into?"] },
      { id: "stranded", depth: "light", opener: "This exact table is stranded somewhere for a week. Who does what?", followups: ["Who's in charge, and does everyone agree?", "Who thinks they're more useful than they are?"] },
      { id: "swap-day", depth: "light", opener: "You each swap lives with someone at this table for a day. Who picks who?", followups: ["Whose day is the easiest?", "What would you break?"] },
      { id: "last-meal", depth: "light", opener: "Last meal, everyone. The real answer, not the impressive one.", followups: ["Who's cooking it?", "Whose is the saddest?"] },
      { id: "letter", depth: "medium", opener: "A letter arrives for each of you from ten years ahead. What's the first line?", followups: ["Who's hoping it doesn't mention something?", "Who wouldn't open it?"] },
    ],
  },

  opinions: {
    title: "Opinions",
    blurb: "Cheerful disagreement — the one thing a table does better than a pair.",
    emoji: "🔥",
    topics: [
      { id: "overrated", depth: "light", opener: "Most overrated thing everyone else loves. Go, and expect an argument.", followups: ["Who at this table is offended?", "What's the underrated opposite?"] },
      { id: "hill", depth: "medium", opener: "Everyone's hill to die on that doesn't matter at all.", followups: ["Who's got the pettiest?", "Is anyone here on the other side of it?"] },
      { id: "advice-bad", depth: "medium", opener: "A piece of standard advice this table thinks is just wrong.", followups: ["Who's been given it?", "What would you say instead?"] },
      { id: "worth-money", depth: "light", opener: "What's worth paying far more for than people do — and what's not worth paying for at all?", followups: ["Who disagrees hardest?", "When did you work that out?"] },
      { id: "rules", depth: "light", opener: "A rule each of you follows that nobody asked you to.", followups: ["Whose is the strangest?", "Has anyone ever broken theirs?"] },
      { id: "split", depth: "light", opener: "Name something completely trivial this table would split down the middle on.", followups: ["Let's find out — hands up.", "Who's surprised by the split?"] },
      { id: "future-wrong", depth: "medium", opener: "What will we all look back on in twenty years and wince at?", followups: ["Who here is part of it?", "What's the version of that from twenty years ago?"] },
      { id: "quit", depth: "medium", opener: "What should more people quit? Everyone answers.", followups: ["Who's already quit it?", "Who should and won't?"] },
      { id: "compliment", depth: "medium", opener: "The best compliment someone could give each of you.", followups: ["Has anyone here ever given it?", "Which compliment would annoy you?"] },
    ],
  },

  "work-life": {
    title: "Work",
    blurb: "For a table where nobody quite knows what the others do all day.",
    emoji: "💼",
    topics: [
      { id: "explain-job", depth: "light", opener: "Everyone explain what they actually do all day. Not the job title — the day.", followups: ["Whose sounds hardest?", "Which part would the rest of us cut?"] },
      { id: "good-day", depth: "light", opener: "What does a genuinely good day at work look like for each of you?", followups: ["Who gets the most of them?", "What makes the bad ones bad?"] },
      { id: "best-boss", depth: "medium", opener: "Best person anyone here has worked for, and what they did differently.", followups: ["Has anyone tried doing it themselves?", "Worst one — no names needed."] },
      { id: "leave-if", depth: "medium", opener: "What would have to happen for each of you to leave?", followups: ["Who's closest to it?", "Where would you go?"] },
      { id: "proud-work", depth: "medium", opener: "The piece of work everyone's proudest of.", followups: ["Did anyone notice at the time?", "Could you do it again?"] },
      { id: "other-life", depth: "medium", opener: "If everyone had taken a completely different path, what would you be doing now?", followups: ["Whose other life sounds best?", "Is it too late?"] },
      { id: "learned-hard", depth: "medium", opener: "What has everyone learned the hard way that they'd tell someone starting out?", followups: ["Who told you, and did you listen?", "What are you still learning the hard way?"] },
    ],
  },

  "deep-cuts": {
    title: "Deep cuts",
    blurb: "For a late hour and people who trust each other. Not a work lunch.",
    emoji: "🌊",
    topics: [
      { id: "proud-quiet", depth: "deep", opener: "Something each of you is proud of that nobody would think to congratulate you for.", followups: ["Did anyone at this table know?", "What did it cost?"] },
      { id: "afraid", depth: "deep", opener: "Something everyone here is quietly afraid of at the moment.", followups: ["How long has it been there?", "What would make it smaller?"] },
      { id: "who-become", depth: "deep", opener: "Is everyone becoming the person they thought they'd be?", followups: ["Where's the gap?", "Is the gap a problem or a relief?"] },
      { id: "forgive", depth: "deep", opener: "Is there someone each of you would like to be on better terms with?", followups: ["What's actually in the way?", "What would the first message say?"] },
      { id: "enough", depth: "deep", opener: "What would 'enough' look like for each of you — the point where you'd stop pushing?", followups: ["Does anyone believe they'd stop?", "Has that number moved?"] },
      { id: "hardest-year", depth: "deep", opener: "The hardest year anyone here has had, and what got you out of it.", followups: ["Who was there?", "What do you know now that you didn't then?"] },
      { id: "regret-small", depth: "deep", opener: "A small regret that's stayed with each of you far longer than it should have.", followups: ["Could it still be fixed?", "Why that one and not a bigger one?"] },
      { id: "seen", depth: "deep", opener: "Who in your life sees each of you most accurately?", followups: ["Is anyone at this table on that list?", "Do you like being seen that clearly?"] },
      { id: "ten-years", depth: "deep", opener: "What does everyone want their life to look like in ten years — really, not the tidy answer?", followups: ["What's the first move?", "What's stopping the first move?"] },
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
