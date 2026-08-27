# Chat Book — working notes

A mobile-first web app that hands you something to say when a conversation goes
quiet. Read `README.md` first for what it does; this file is the things that are
easy to get wrong when changing it.

## The product constraint everything follows from

The app is opened **one-handed, at arm's length, mid-conversation**, in the two
seconds before a pause becomes a silence. Every design decision below is
downstream of that, and a change that ignores it will look fine in review and be
wrong in use:

- **`/` deals a card on load.** No landing screen, no menu, no "start" button.
  If you find yourself adding a step before the first topic appears, don't.
- **The primary action is at the BOTTOM.** The top of a 6" phone is not
  reachable one-handed. `phone.spec.ts` asserts "Another" sits below the halfway
  line and on screen; it is there to fail a refactor that moves it.
- **`opener` is a sentence you read aloud**, never a subject heading. "Travel"
  leaves the holder exactly where they started. Reject any topic that is a noun
  phrase.
- **Follow-ups are visible, not behind a tap.** One question buys thirty seconds
  and then the silence is back with the phone in a pocket.
- **44px minimum on anything tappable.** A miss costs more attention than the
  interaction was worth, because the holder is looking at a person.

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

### The scoping protocol — the one clever bit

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
