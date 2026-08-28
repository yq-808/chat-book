# Chat Book — working notes

A mobile-first web app that hands you something to say when a conversation goes
quiet. Read `README.md` first for what it does; this file is the things that are
easy to get wrong when changing it.

## How work ships, at this stage

**Commit to `main`, push, and run `pnpm deploy`.** No branch, no PR, no review
gate. There is one holder, one notebook and one environment, so a branch would
only be a place for finished work to wait — and the fastest way to find out
whether a change to this app is right is to hold it in a real conversation.

That is a decision about the stage, not about care. The parts that catch real
mistakes still run, and `deploy.sh` runs `typecheck`, `test` and `build` before
it will ship anything. **Revisit this the moment a second person is committing**:
the whole argument above rests on there being no one else whose work could be
broken between your push and your deploy.

## The product constraint everything follows from

The app is opened **one-handed, at arm's length, mid-conversation**, in the two
seconds before a pause becomes a silence. Every design decision below is
downstream of that, and a change that ignores it will look fine in review and be
wrong in use:

- **`/` deals a card on load.** No landing screen, no menu, no "start" button.
  If you find yourself adding a step before the first topic appears, don't.
- **The picker is a card, a swipe, and two buttons.** Fun/Real, and that is the
  whole screen. No scope controls, no Back/Next, no bottom bar — the controls
  were decisions to make before the app did anything, the buttons were the
  gesture written out longhand, and the bar was four destinations on a page with
  one job. `pick.spec.ts` and `phone.spec.ts` pin all three absences, because
  each one is the kind of thing that creeps back a control at a time.
- **The swipe needs `touch-action: pan-x`, and this is not optional.** Without
  it iOS claims a vertical drag as a page scroll, sends `touchcancel` instead of
  the moves, and the handler never runs — the gesture is dead on a real phone
  while working perfectly in every desktop browser you would test it in. The
  handler fires on `touchmove` for the same reason. See the long notes in
  `Pick.css` and `Pick.tsx` before touching either.
- **Nothing on the picker may scroll.** That follows directly from the line
  above: `pan-x` gives every vertical drag to the app, so content you would have
  to scroll to is content a thumb cannot reach. The page fills the viewport
  (`.wrap.pick`, phone widths only) and `phone.spec.ts` fails if it ever exceeds
  it. Adding anything to this page means checking it still fits.
- **What you tap is at the BOTTOM.** The top of a 6" phone is not reachable
  one-handed. That is why the tone strip is at the foot of the page rather than
  under the header; `phone.spec.ts` asserts it sits below the halfway line and
  on screen.
- **`opener` is a sentence you read aloud**, never a subject heading. "Travel"
  leaves the holder exactly where they started. Reject any topic that is a noun
  phrase.
- **Follow-ups are visible, not behind a tap.** One question buys thirty seconds
  and then the silence is back with the phone in a pocket.
- **44px minimum on anything tappable**, with two named exceptions. A miss costs
  more attention than the interaction was worth, because the holder is looking at
  a person. The star and "Used it" are smaller because both are marks a second
  tap undoes; everything that moves you through the deck is 44 and `phone.spec.ts`
  holds it there.

## Architecture

Same shape as the sibling `money-diary`, deliberately.

- `src/core/` — storage (`ObjectStore`: local FS, GCS and S3), auth, http, cache,
  marks, and the module contract. Imports no module, ever.
- `src/modules/<id>/` — `pick`, `notebook`, `friends`, `marks`. Each declares
  pages, routes, CLI commands, a nav entry, and `topics()`.
- `src/server/` — `node:http`. Authenticate, find the route, call it. Adding a
  feature must not touch this file.
- `client/` — one `.html` + one `main.*.tsx` per page; Vite builds to `web/dist`.

**Runtime dependencies: one** (`minimist`). React compiles into `web/dist` at
build time. S3 is `fetch` + `node:crypto`. Keep it that way — if a change wants
an SDK, that is a signal to look at what it is actually doing.

### The deck, and why Back is not a second draw

The picker keeps every view it has dealt this sitting and an index into them.
Back walks the index; Next walks it forward and only fetches when it reaches the
end. That is what makes the gesture read as a feed rather than a re-roll — going
back has to return the card you just had, not another draw that happens to be
nearby, and a spec that only checked "the text changed" would not tell the
difference. `pick.spec.ts` does.

Two consequences worth knowing before editing `Pick.tsx`:

- **A mark tapped on a card has to be written back into the deck entry**
  (`patchCard`). The deck holds each card as it was DEALT, so without the patch,
  swiping back shows an empty star and the next tap silently un-stars it.
- **Dealing must not happen inside a `setDeck` updater.** React runs updaters
  twice under StrictMode; a fetch in one is two requests and a card thrown away
  unseen. `forward` reads `deck` from the closure for exactly this reason.

Changing the tone throws the deck away: the cards behind you were drawn under a
question you are no longer asking.

The e2e specs drive the deck with **the arrow keys**, not the gesture —
Playwright cannot express a swipe, and there are no buttons left to click. So
everything downstream of `forward`/`back` is covered and the gesture itself is
not. It is the one part of this page that has to be checked in a browser.

### Tone is a coarsening of `depth`, not a rename of it

The content has three grades (`light`/`medium`/`deep`) and the phone has two
buttons: `fun` → light, `real` → medium + deep (`TONES` in `pick.ts`). Every
depth belongs to exactly one tone, so the two buttons between them are the whole
shelf and no topic is unreachable — `pick.test.ts` asserts the two pools sum to
the whole. `--depth` still takes the finer grade on the CLI, where the reader is
sitting at a laptop and can tell medium from deep, and it wins over `--tone`.

### The scoping protocol — intact, but no longer on the phone

The picker page sends no `friend` and no `pack`: it draws from the shared shelf,
shows no scope, and offers no control to change one. The protocol below is still
live on `/api/pick` and `pnpm pick --friend sam`, and it is still what
`pick.test.ts` pins — but the only thing the phone reads a person's topics and
`avoid` list on now is `/friend?id=…`. **Anything that puts a scope back on the
picker has to put the `avoid` list back with it**; a personal draw without the
list of what not to raise is the one combination this app must not ship.

`pick` narrows to a person without any module importing another. Only `friends`
knows which packs suit Sam; only `notebook` knows what is in them. So:

- `friends.topics({friend})` returns Sam's own cards **plus `scopePacks`** — the
  pack ids it endorses — plus `scopeLabel` and `avoid`.
- `notebook.topics({})` returns every pack card it has.
- `draw()` intersects: personal cards always survive, pack cards survive only if
  endorsed.

Two consequences that are load-bearing and are pinned by `pick.test.ts`:

- **No `scopePacks` anywhere means everything is eligible.** Switch `friends`
  off and the picker draws from the whole shelf — correct by construction, not
  by a special case.
- **An empty `packs` list becomes `undefined`, not `[]`.** A person with no
  packs named has expressed no preference and draws from the whole shelf. `[]`
  would mean "endorses nothing" and leave them with a pool of three.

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
single-holder by design and the loss would be one star. Don't add a lease for
it without a reason.

## Content

`data/packs/*.json` and `data/friends/*.json`, edited on a laptop and uploaded
by `pnpm push`. `data/` is gitignored — it has real names in it. The seed
content lives in `scripts/seed.mts` instead.

There is **no editor in the app**, on purpose: writing a good opener is slow and
considered; the app's job is instant. Different tools.

`push` never uploads `marks/` — the deployed app writes those as you tap, so a
laptop copy is always older and would silently un-star things.

Pack files are validated on read (`parsePack`). The rule: **reject anything that
would hand the holder a broken card mid-conversation** (no opener, duplicate
topic ids), **forgive anything cosmetic** (missing emoji, unknown depth). A file
that fails is REPORTED on the shelf, never silently skipped — these are
hand-uploaded, so a malformed one is a pack the holder believes is live.

## Gotchas

- **A freshly-pushed pack is invisible for up to 10 minutes.** That is the read
  cache. `?fresh=1` on any URL drops it.
- **Optimistic writes.** The star and "Used it" update the UI before the POST
  lands. Any e2e spec that taps one and then navigates must
  `waitForResponse` — asserting the label only proves the optimistic update ran,
  and `goto` aborts the request. `saved.spec.ts` has the helper.
- **The e2e store is shared across the whole run** and both projects run every
  spec. Specs may SET a mark; never clear one, or they race their own twin.
- **`--` is stripped before minimist parses.** pnpm forwards it verbatim, and
  minimist's default sweeps everything after it into `_`, so
  `pnpm pick -- --friend sam` would silently ignore the flag. `cli.test.ts`
  pins it.
- **Playwright's phone project is webkit** (`devices["iPhone 14"]`), so a fresh
  clone needs `pnpm exec playwright install webkit`. That is deliberate: Safari
  is where mobile CSS actually breaks.
- **`.html` is not servable from `web/dist`.** One build ships every page
  whatever the module set is, so pages are served only through the module page
  table — otherwise `/friends.html` would 200 with the friends module off.
