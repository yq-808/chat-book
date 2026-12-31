# Chat Book — working notes

A mobile-first web app that hands you something to say when a group conversation
goes quiet. Read `README.md` first for what it does; this file is the things that
are easy to get wrong when changing it.

## How work ships, at this stage

**Always work on `main`. Pull the latest remote `main` first, do the work, push
to remote `main`, then run `pnpm deploy`.** Every time — no branch, no PR, no
review gate.

```bash
git pull --rebase origin main   # before starting
# ... the work ...
git push origin main
pnpm deploy                     # or `pnpm deploy -- --content` if data/packs changed
```

There is one holder, one notebook and one environment, so a branch would only be
a place for finished work to wait — and the fastest way to find out whether a
change to this app is right is to hold it in a real conversation. The pull comes
first because the deployed copy is the same `main`: starting from a stale one
means the push either fails or quietly reverts something already live.

That is a decision about the stage, not about care. The parts that catch real
mistakes still run, and `deploy.sh` runs `typecheck`, `test` and `build` before
it will ship anything. **Revisit this the moment a second person is committing**:
the whole argument above rests on there being no one else whose work could be
broken between your push and your deploy.

## The product constraint everything follows from

The app is opened **one-handed, at arm's length, mid-conversation**, in the two
seconds before a pause becomes a silence — and read out to a TABLE, not to one
person. Every design decision below is downstream of that, and a change that
ignores it will look fine in review and be wrong in use:

- **`/` deals a card on load.** No landing screen, no menu, no "start" button.
  If you find yourself adding a step before the first topic appears, don't.
- **There is one screen, and it is the only one.** A card, a swipe, and two
  buttons. There is no nav bar, no scope control, no Back/Next, and — since the
  browse pages were deleted — no link off the page at all. `pick.spec.ts` and
  `phone.spec.ts` both assert `a` has a count of zero, because "just one link to
  the rest of it" is exactly how the four destinations grew last time.
- **The swipe needs `touch-action: pan-x`, and this is not optional.** Without
  it iOS claims a vertical drag as a page scroll, sends `touchcancel` instead of
  the moves, and the handler never runs — the gesture is dead on a real phone
  while working perfectly in every desktop browser you would test it in. See the
  long notes in `Pick.css` and `Pick.tsx` before touching either.
- **Nothing on the page may scroll.** That follows directly from the line above:
  `pan-x` gives every vertical drag to the app, so content you would have to
  scroll to is content a thumb cannot reach. The page fills the viewport
  (`.wrap.pick`, phone widths only) and `phone.spec.ts` fails if it ever exceeds
  it. Adding anything to this page means checking it still fits.
- **What you tap is at the BOTTOM.** The top of a 6" phone is not reachable
  one-handed. That is why the tone strip is at the foot of the page rather than
  under the header; `phone.spec.ts` asserts it sits below the halfway line and
  on screen.
- **`opener` is a sentence you read aloud to the room** — never a subject
  heading, never an interview question, and never a round. Three ways to get it
  wrong, and only the first is obvious: "Travel" leaves the holder where they
  started; "what do you remember about the first time we met?" leaves the rest
  of the table watching two people talk; and "everyone go round, smallest wins"
  appoints a host and hands every quiet person a turn they now have to take.
  Writing for a group is NOT writing for a party. The card asks once, to the
  air, and is then left alone — anyone can pick it up, anyone can let it pass.
  The three tests are written out at the top of `scripts/seed.mts`.
- **Follow-ups are visible, not behind a tap**, and they WIDEN the question
  (*anyone else find that?*, *does it go the other way?*) rather than pressing
  whoever answered or nominating who is next. One question buys thirty seconds;
  in a group, a question aimed at one person buys less, and a question that goes
  round the table has stopped being a conversation.
- **44px minimum on anything tappable**, with one named exception. A miss costs
  more attention than the interaction was worth, because the holder is looking at
  people. The like is smaller because it is a mark a second tap undoes;
  everything that moves you through the deck is 44 and `phone.spec.ts` holds it
  there.
- **Nothing sits behind the words.** The card used to be ruled paper. The lines
  were the one part of the notebook metaphor that cost the sentence legibility,
  and the sentence is the product. The margin rule stayed; the rules went.

## Architecture

Same shape as the sibling `money-diary`, deliberately.

- `src/core/` — storage (`ObjectStore`: local FS, GCS and S3), auth, http, cache,
  marks, refs, the Firestore like history, and the module contract. Imports no
  module, ever.
- `src/modules/<id>/` — `pick`, `notebook`, `marks`, `listen`. Each declares
  pages, routes, CLI commands, and `topics()`. Only `pick` has a page.
- `src/server/` — `node:http`. Authenticate, find the route, call it. Adding a
  feature must not touch this file.
- `client/` — one page: `index.html` + `main.index.tsx`; Vite builds to
  `web/dist`.

**Runtime dependencies: one** (`minimist`). React compiles into `web/dist` at
build time. S3 is `fetch` + `node:crypto`; GCS and Firestore are `fetch` plus a
metadata-server token they share (`core/gcp-token.ts`); Gemini audio listening
(`modules/listen/`) is plain `fetch` against the AI Studio free-tier REST API.
Keep it that way — if a change wants an SDK, that is a signal to look at what it
is actually doing.

### What was deleted, and why it must not come back

There used to be a shelf you could browse, a page per person holding the topics
you had ready for them, a list of what you had liked, and a bottom bar joining them. All of it
is gone, along with the `friends` module, the `nav` hook on the module contract,
`/api/modules`, and the per-person scoping protocol that let the picker narrow a
draw to one person without either module importing the other.

Two things follow, and both are easy to undo by accident:

- **The module contract has no `nav`.** Adding one back is how a second screen
  starts. If a module ever needs a page again, that is a decision to make on
  purpose, not a field to fill in.
- **A topic belongs to a pack, not a person.** `TopicCard` has no `personal`
  flag and `refOf` builds `pack:<id>/<topic>` only. Personal topics were the
  reason for half the contract, and they are also the opposite of the content
  rule above: a card written for one person is a card the rest of the table sits
  through.

### The deck, and why back is not a second draw

The picker keeps every view it has dealt this sitting and an index into them.
Back walks the index; forward walks it forward and only fetches when it reaches
the end. That is what makes the gesture read as a feed rather than a re-roll —
going back has to return the card you just had, not another draw that happens to
be nearby, and a spec that only checked "the text changed" would not tell the
difference. `pick.spec.ts` does.

Three consequences worth knowing before editing `Pick.tsx`:

- **A mark tapped on a card has to be written back into the deck entry**
  (`patchCard`). The deck holds each card as it was DEALT, so without the patch,
  swiping back shows the like switched off and the next tap silently un-likes it.
- **Dealing must not happen inside a `setDeck` updater.** React runs updaters
  twice under StrictMode; a fetch in one is two requests and a card thrown away
  unseen. `forward` reads `deck` from the closure for exactly this reason.
- **The page owns the card's motion, not the CSS.** There is no "dealt"
  animation class any more. `Pick.tsx` writes `transform` straight onto `.deal`,
  because for most of a gesture the card's position is a continuous function of
  where the thumb is, and no class can hold one.

Changing the tone throws the deck away: the cards behind you were drawn under a
question you are no longer asking.

### The gesture

The card **follows the finger** and is only resolved when the finger **lifts**.
That ordering is the whole feel of the app, and an earlier version fired the move
mid-drag, which read as the screen reacting to something you had not finished
doing. What that costs is bookkeeping, held in three refs in `Pick.tsx`:

- The axis is decided once, after 8px, and never revisited — otherwise a
  sideways drag across the tone strip ends up throwing the card away.
- `touchcancel` is handled **exactly like** `touchend`. It is not an error path;
  it is how a gesture ends when something else claims it, and ignoring it leaves
  the card stranded wherever the thumb was.
- The move happens AFTER the exit animation, not with it, because the next card
  may not exist yet — the deck's last card has to be fetched. `pending` holds the
  direction of a move that has been started and not landed, and the effect that
  watches `deck.at` is what brings the new card in (or puts the old one back, if
  the draw failed).
- Dragging down at the front of the deck rubber-bands rather than committing:
  there is nothing behind you, and a gesture that promises a move it cannot make
  is worse than one that resists.

`swipe.spec.ts` drives all of that with **synthesized touch events**, which is
worth being precise about. It pins the state machine — follow, threshold on
release, spring back, rubber band — and that is the part an edit is most likely
to break. It does NOT prove the gesture works on a phone: synthesized events skip
the browser's own arbitration, and that arbitration is exactly where the real
failure lives. Delete `touch-action: pan-x` and every assertion in that file
still passes while the app is dead in the hand. The rest of the specs drive the
deck with **the arrow keys**, which reach the same `forward`/`back`.

### Tone is a coarsening of `depth`, not a rename of it

The content has three grades (`light`/`medium`/`deep`) and the phone has two
buttons: `fun` → light, `real` → medium + deep (`TONES` in `pick.ts`). Every
depth belongs to exactly one tone, so the two buttons between them are the whole
shelf and no topic is unreachable — `pick.test.ts` asserts the two pools sum to
the whole. `--depth` still takes the finer grade on the CLI, where the reader is
sitting at a laptop and can tell medium from deep, and it wins over `--tone`.

### Continuous ambient listening

There is deliberately **no Listen or Record button** on the screen: `.strip.tones`
holds only `Fun` and `Real` (44px tap targets). When `GET /api/listen/status`
reports `configured: true`, `createAmbientController` (`client/src/lib/ambient.ts`)
captures continuous rolling background audio windows (`recordAudioWindow` creates
a fresh `MediaRecorder` per window without stopping the underlying `MediaStream`
tracks):

- **Local silence gate.** `createSpeechMonitor` measures RMS amplitude on an
  `AnalyserNode` (failing open when `AudioContext` is unavailable or still
  suspended before the first tap) so silent windows skip `/api/listen/suggest`.
- **Seamless deck blending.** `blendAmbientSuggestions` weaves fresh AI cards
  into the same swipeable deck, preserves visited history, replaces unseen stale
  AI cards ahead, deduplicates openers, and auto-advances with a subtle dissolve
  only when the holder is idle at the leading edge — never dimming `.pick-card`
  with `.waiting` and never showing spinners or error banners on background
  `quiet: true` or transient upstream failures.
- **Tone & browser-policy resilience.** Tapping `Fun` or `Real` keeps the mic
  stream alive, bumps `toneEpoch` to discard stale in-flight responses, and
  steers the next window. Browser autoplay gesture gates start silently on the
  first interaction; explicit mic denial shows only the understated `.mic-hint`
  status line inside the fixed phone viewport.

### Storage

`GCS_BUCKET` set → Cloud Storage (the deployed copy); `S3_BUCKET` set → S3;
neither → `data/`. Both set throws. Nothing above `core/storage/` knows which.

GCS authenticates as the Cloud Run service account via the metadata server, so
there is no key to leak. `GOOGLE_OAUTH_TOKEN` overrides that lookup — it is how
`deploy.sh --content` pushes from a laptop, which has no metadata server, while
keeping the upload on the driver so `push.ts` still parses every file first.

The S3 driver signs by hand (`sigv4.ts`). Before touching it, read
`sigv4.test.ts`: it pins the canonical request against **AWS's own published
worked example**, byte for byte. Two encoding rules bite —

- S3 percent-encodes the canonical URI **once** (other services do it twice),
  and `/` inside a key is left alone.
- `encodeURIComponent` is the wrong encoder: it leaves `!'()*` intact and AWS
  wants them escaped. A key with an apostrophe signs wrong without `uriEncode`.

`marks/index.json` is one object, read-modify-write, serialised by an in-process
queue. That covers a double-tap; it does not cover two instances. The app is
single-holder by design and the loss would be one like. Don't add a lease for
it without a reason.

### A like writes twice, and only one of them matters

`marks/index.json` is the live state the picker weights on. `core/firestore.ts`
appends a second, attributed row to a history **nothing reads** — the user, the
ref, like or un-like, and when.

Three things about it that an edit gets wrong:

- **It cannot fail the like.** `recordLike` never rejects; a bad response is
  logged and swallowed. The like is the product.
- **It is awaited, not detached.** Fire-and-forget looks obviously right here and
  is wrong: Cloud Run throttles CPU once the response is sent, so a detached
  write may simply not happen. The cost of awaiting is invisible because the card
  already moved optimistically.
- **The user comes from IAP and is trusted ONLY behind IAP.**
  `x-goog-authenticated-user-email` is a plain header; without a proxy in front
  to sign it, any caller could send any name. `requestUser` in `core/auth.ts`
  checks `iapEnabled()` first for that reason, and `auth.test.ts` pins it.

Unset `FIRESTORE_PROJECT` makes the whole thing a no-op, which is what keeps a
laptop and the e2e run off a real database — `test/e2e/harness.ts` clears it
alongside the bucket variables, because the specs tap the like.

### What was removed with "Used it"

There was a second mark: "Used it" rested a topic for six weeks so a question
would not reach the same people twice. The button, the `used` map in the marks
file, the cooldown weight in `pick.ts`, `PickView.resting` and the "N resting"
line are all gone. Two consequences:

- **A repeat is now possible.** The only thing stopping one is `exclude`, the
  picker's memory of this sitting, which is a much shorter memory than six weeks.
- **`weightOf` lost its clock**, and `DrawOptions.now` went with it. Nothing read
  it; a parameter nothing reads is one every future reader has to check the
  emptiness of. A stale `used` key still sits in the deployed marks file and is
  simply never read — the next like write drops it.

## Content

`data/packs/*.json`, edited on a laptop and uploaded by `pnpm push`. `data/` is
gitignored; the starting set lives in `scripts/seed.mts`, whose header holds the
rules every opener has to pass.

There is **no editor in the app**, on purpose: writing a good opener is slow and
considered; the app's job is instant. Different tools.

`push` never uploads `marks/` — the deployed app writes those as you tap, so a
laptop copy is always older and would silently un-like things.

Pack files are validated on read (`parsePack`). The rule: **reject anything that
would hand the holder a broken card mid-conversation** (no opener, duplicate
topic ids), **forgive anything cosmetic** (missing emoji, unknown depth). A file
that fails is REPORTED by `pnpm packs`, never silently skipped — these are
hand-uploaded, so a malformed one is a pack the holder believes is live.

## Gotchas

- **A freshly-pushed pack is invisible for up to 10 minutes.** That is the read
  cache. `?fresh=1` on any URL drops it.
- **Optimistic writes.** The like updates the UI before the POST lands. Any e2e spec that taps one must `waitForResponse` before navigating —
  asserting the label only proves the optimistic update ran, and `goto` aborts
  the request.
- **The e2e store is shared across the whole run** and both projects run every
  spec. Specs may SET a mark; never clear one, or they race their own twin.
- **`--` is stripped before minimist parses.** pnpm forwards it verbatim, and
  minimist's default sweeps everything after it into `_`, so
  `pnpm pick -- --pack rescue` would silently ignore the flag. `cli.test.ts`
  pins it.
- **Playwright's phone project is webkit** (`devices["iPhone 14"]`), so a fresh
  clone needs `pnpm exec playwright install webkit`. That is deliberate: Safari
  is where mobile CSS actually breaks.
- **`.html` is not servable from `web/dist`.** The page is served only through
  the module page table, so a build output file can never become a URL by
  accident.
