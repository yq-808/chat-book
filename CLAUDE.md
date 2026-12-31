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
  it. Adding anything to this page means checking it still fits — even when
  `.persona-bar`, `.mic-hint`, and `· Offline` are all visible together.
- **What you tap is at the BOTTOM.** The top of a 6" phone is not reachable
  one-handed. That is why the tone strip is at the foot of the page rather than
  under the header; `phone.spec.ts` asserts it sits below the halfway line and
  on screen.
- **`opener` is a sentence you read aloud to the room** — never a subject
  heading, never an interview question, and never a round. The card asks once,
  to the air, and is then left alone — anyone can pick it up, anyone can let it
  pass. The three tests are written out at the top of `scripts/seed.mts`.
- **Follow-ups are visible, not behind a tap**, and they WIDEN the question
  (*anyone else find that?*, *does it go the other way?*) rather than pressing
  whoever answered or nominating who is next.
- **44px minimum on anything tappable**, with the sole documented exception of
  the card's compact reversible `👍` (`.like-btn`) and `👎` (`.dislike-btn`)
  marks. `.persona-reset` achieves a full `>= 44px` hit target via negative
  vertical margin hit-slop (`min-height: 44px; padding: 12px 10px; margin: -12px 0`)
  without adding layout height, and everything in `.strip.tones` (`Fun`, `Real`)
  is `>= 44px`.
- **Nothing sits behind the words.** The margin rule stayed; the ruled lines went.

## Architecture

Same shape as the sibling `money-diary`, deliberately.

- `src/core/` — storage (`ObjectStore`: local FS, GCS and S3), auth, http, cache,
  marks (`liked`, `disliked`, bounded `feedback`, idempotent `processedEventIds`),
  refs, the Firestore like history, and the module contract. Imports no module.
- `src/modules/<id>/` — `pick` (`/`, `/api/pick`, `/api/catalog`), `notebook`,
  `marks` (`/api/marks`, `/api/feedback/sync`), `listen` (`/api/listen/status`,
  `/api/listen/suggest`). Only `pick` has a page.
- `src/server/` — `node:http`. Authenticate, find the route, call it.
- `client/public/sw.js` — IAP-safe Service Worker caching the app shell
  (`chat-book-shell-v2`). Navigation is network-first and caches **only**
  `res.ok && res.type === "basic"` HTML (never `302` IAP redirects, `401`, `403`,
  or `5xx`); `/assets/*` is cache-first; `/api/*` and `/sw.js` always pass
  straight through to network.
- `client/src/data/` — strict React-free Data & Offline Sync Layer (`types.ts`,
  `storage.ts`, `persona.ts`, `scheduler.ts`, `store.ts`).
- `client/src/pages/Pick.tsx` & `client/src/components/TopicCard.tsx` — strict
  Presentation Layer. **Never** call `getPick`, `setMark`, `getCatalog`, or
  `fetch` directly from `Pick.tsx` or `TopicCard.tsx`; consume only
  `createChatBookStore` and `createAmbientController`.

**Runtime dependencies: one** (`minimist`). React compiles into `web/dist` at
build time. Keep zero new runtime dependencies.

### v2 Offline Data Layer, 👍/👎 Scheduling & Style Persona

- **Offline usability.** `createChatBookStore` synchronously loads persisted
  state (`chatbook:v2:state`) on construction so previously visited devices deal
  a card immediately offline, then hydrates via `GET /api/catalog` when online
  without wiping unacknowledged `pendingSync` ops or replacing an active card.
  When offline (`!snapshot.online`), never show `.err` or clear the card —
  append ` · Offline` inside `.pick-count`.
- **👍 / 👎 feedback scheduling.** Keep `.like-btn` solely on `👍` and
  `.dislike-btn` on `👎` (so `.topic .like-btn` uniquely identifies `👍`).
  Disliking the active card suppresses exact/signature/`>= 0.65` Jaccard-similar
  openers and smoothly advances (`commit(1)`). Liking a card pauses it on a
  resurfacing cooldown (`LIKE_COOLDOWN_DRAWS = 8` draws or
  `LIKE_COOLDOWN_MS = 20 min` locally; `LIKE_COOLDOWN_MS` on the server draw)
  before bringing it back with a higher weight. Offline taps queue idempotent
  events and replay via `POST /api/feedback/sync` on reconnect.
- **User Style Persona & balanced exploration.** Once `totalLikes + totalDislikes >= 2`,
  `inferUserPersona` computes a concise summary (`<= 38` chars) shown in
  `.persona-bar` with an unobtrusive `Reset` button. Both local offline ranking
  and online AI prompts follow the **Balanced Conversational-Cue + Divergent
  Exploration Rule**: live audio/transcript context is treated as a
  conversational clue rather than a rigid fence (`buildListenPrompt` balances
  1–2 context-grounded bridges with 1–2 persona/tone-guided serendipitous
  pivots, and `scheduler.ts` enforces `EXPLORATION_FLOOR_WEIGHT = 0.55` so
  non-avoided fresh packs always retain real discovery probability).

### The deck, the gesture, and continuous ambient listening

- **Back walks history; forward walks forward and draws at the leading edge.**
  Changing `Fun` / `Real` resets the deck under the new tone.
- **The card follows the finger and resolves on lift** (`SWIPE_PX = 48`,
  `AXIS_PX = 8`, `RUBBER = 0.28`, `touchcancel` handled like `touchend`).
- **Continuous ambient listening.** Zero Listen/Record button anywhere on
  screen. `createAmbientController` skips silent windows via `SpeechMonitor`,
  pauses cleanly while offline (`setOnline(false)` without backoff penalties,
  resuming on `setOnline(true)`), forwards `userPersona`, `dislikedOpeners`, and
  `cooldownOpeners` from `store.getAiContext()` to `/api/listen/suggest`, and
  delivers suggestions into `store.ingestAmbientSuggestions(...)`.

### Storage & Firestore like history

`GCS_BUCKET` → Cloud Storage; `S3_BUCKET` → S3 (`sigv4.ts`); neither → `data/`.
`marks/index.json` is serialised in-process by `writeQueue` and normalizes both
legacy `{ liked: string[] }` and `{ liked: Record<string, string> }` files.
`core/firestore.ts` (`recordLike`) is awaited (never detached, because Cloud Run
throttles CPU after response) and never rejects; `requestUser` trusts
`x-goog-authenticated-user-email` **only** when `iapEnabled()` is true.

## Gotchas

- **A freshly-pushed pack is invisible for up to 10 minutes.** `?fresh=1` on any
  URL drops the in-memory cache.
- **Server `pnpm typecheck` compiles `src/test/e2e/*.spec.ts` under `lib: ["ES2022"]` (no DOM).**
  Declare narrow local browser types inside `*.spec.ts` rather than widening
  `tsconfig.json`'s `lib`.
- **The e2e store is shared across parallel specs, and WebKit SW bypasses `page.route`.**
  `playwright.config.ts` defaults to `serviceWorkers: "block"` so `page.route`
  interception works reliably on WebKit (`[phone]`) and Chromium (`[desktop]`),
  while real `/sw.js` registration and offline `page.reload()` run under
  `serviceWorkers: "allow"` on Chromium in `offline.spec.ts`. Specs testing
  dislikes or offline sync must intercept `/api/feedback/sync` and `/api/marks`
  so parallel `pick.spec.ts` pool-count checks remain isolated.
- **`.html` is not servable from `web/dist`.** `/` is served through the module
  page table; `/sw.js` is served by `serveStatic` with `Cache-Control: no-cache`.
