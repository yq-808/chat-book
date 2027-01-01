# Chat Book — working notes

A mobile-first web app that hands you something to say when a group conversation
goes quiet. Read `README.md` first for what it does; this file is the things that
are easy to get wrong when changing it. (`AGENTS.md` and `CLAUDE.md` are kept in
sync.)

## How work ships (Standing Auto-Push & Auto-Deploy Rule)

**Always work on `main`. Pull the latest remote `main` first, complete the
verified quality workflow below, then ALWAYS `git push origin main` and
immediately run `scripts/deploy-iap.sh` directly — no branch, no PR, and no
separate deploy confirmation pause needed.**

```bash
git pull --rebase origin main   # before starting
# ... implement & verify (quality workflow below) ...
git push origin main
bash scripts/deploy-iap.sh      # live Cloud Run IAP deployment (pass env vars as configured)
```

### Verified Quality Workflow (Before Every Push & Deploy)

1. **Offload heavy work when available:** Offload heavy multi-file work, audits,
   and cold-start reviews when available to keep coordinator context lean.
2. **Full local verification (must be 100% green):**
   ```bash
   pnpm typecheck && pnpm check && pnpm lint && pnpm test && pnpm test:e2e && pnpm build
   ```
   Playwright E2E (`pnpm test:e2e`) must pass on both **iPhone 14 WebKit**
   (`[phone]`) and **Desktop Chrome** (`[desktop]`), covering Tinder left/right
   swipes, thumb-arc 44px controls, `0px` mobile overflow, offline Data Layer +
   Service Worker reload, and reconnect sync.
3. **2-Round Factory-Style Cold-Start Multi-Lens Review (`0 P0 / 0 P1`):**
   Before pushing, run two fresh cold-start review rounds across independent
   lenses (mobile gestures/iOS Safari, UI/offline/persona invariants, and
   tests/public-repo hygiene). Fix every verified P0/P1 finding and re-run full
   verification until Round 2 passes with **`0 P0 / 0 P1`**.
4. **Public-repo hygiene:** This is a **public** repository. Verify zero
   corporate references, zero personal emails, zero hardcoded cloud project IDs
   or secrets in tracked or untracked files, zero new runtime npm dependencies
   beyond `minimist`, and **never** include `Co-Authored-By:` AI trailers in
   commit messages.
5. **Direct push & deploy:** Once steps 2–4 pass cleanly, commit cleanly on
   `main`, run `git push origin main`, and immediately run
   `bash scripts/deploy-iap.sh` to update the live Cloud Run IAP service and
   verify the new serving revision (`pnpm deploy` remains available for the
   alternative non-IAP deploy script; pass `-- --content` when `data/packs`
   change).

There is one holder, one notebook and one environment, so a branch or manual
deploy pause only leaves finished work waiting — and the fastest way to find out
whether a change to this app feels right is to hold it in a real conversation.
The pull comes first because the deployed copy is the same `main`: starting from
a stale one means the push either fails or quietly reverts something already
live. **Revisit this the moment a second person is committing**: the whole
argument above rests on there being no one else whose work could be broken
between your push and your deploy.

## The product constraint everything follows from

The app is opened **one-handed, at arm's length, mid-conversation**, in the two
seconds before a pause becomes a silence — and read out to a TABLE, not to one
person. Every design decision below is downstream of that, and a change that
ignores it will look fine in review and be wrong in use:

- **`/` deals a card on load.** No landing screen, no menu, no "start" button.
  If you find yourself adding a step before the first topic appears, don't.
- **There is one screen, and it is the only one.** One clean card deck, a pure
  Tinder left/right swipe, three thumb-arc card-action buttons (`Previous topic`,
  `Pass on this topic`, `Like this topic`), and two tone buttons (`Fun`, `Real`).
  There is no nav bar, no Listen button, no cramped buttons inside the card, and
  no link off the page at all. `pick.spec.ts` and `phone.spec.ts` both assert `a`
  has a count of zero.
- **Pure Tinder Left/Right Swipe on `.pick-card` with `touch-action: pan-y` and
  `EDGE_GUARD_PX = 24`.** Touch and mouse-only pointer drag listeners are scoped
  to `.pick-card` (not `.wrap.pick`) with `touch-action: pan-y` so vertical
  gestures never collide with horizontal card swipes, and touch starts within
  `24px` of the left or right viewport edge are ignored so iOS Safari's edge
  Back/Forward gesture stays conflict-free. After `AXIS_PX = 8`, axis lock favors
  curved horizontal thumb arcs (`|dx| >= |dy| * 0.8`), follows the finger 1:1
  with gentle rotation (`±14deg`) and 60fps CSS-variable drag stamps
  (`--like-alpha`, `--pass-alpha`), and commits **Right (`👍 Like` + next)** at
  `dx >= 72` or flick (`dx >= 34 && vx >= 0.42`) and **Left (`👎 Pass` + next)**
  at `dx <= -72` or flick (`dx <= -34 && vx <= -0.42`).
- **Nothing on the page overflows the phone viewport.** `.wrap.pick` fills the
  phone viewport (`390×844` iPhone 14) with `overflow-x: clip` and `0px` vertical
  or horizontal scroll overflow — even when `.swipe-hint`, `.card-actions`,
  `.strip.tones`, `.pick-count` (`· Offline`), `.persona-bar`, and `.mic-hint`
  are all visible together.
- **What you tap is at the BOTTOM, and every control clears 44px.** Zero cramped
  buttons remain inside `TopicCard`. Every tappable control clears Apple's 44px
  minimum (`Previous topic` `46×46`, `Pass on this topic` & `Like this topic`
  `56×56` circles, `Fun` & `Real` `>= 44px`, and `.persona-reset` `>= 44×44px`
  via `min-width: 44px; min-height: 44px` and negative vertical margin hit-slop
  `padding: 10px 10px; margin: -10px 0`), and `phone.spec.ts` asserts all five
  main controls sit in the lower half of the phone screen.
- **`opener` is a sentence you read aloud to the room** — never a subject
  heading, never an interview question, and never a round. The card asks once,
  to the air, and is then left alone — anyone can pick it up, anyone can let it
  pass. The three tests are written out at the top of `scripts/seed.mts`.
- **Follow-ups are visible, not behind a tap**, and they WIDEN the question
  (*anyone else find that?*, *does it go the other way?*) rather than pressing
  whoever answered or nominating who is next.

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
  `res.status === 200 && res.type === "basic" && !res.redirected` HTML (never
  `302` IAP redirects, redirected responses, `401`, `403`, or `5xx`);
  `/assets/*` is cache-first; `/api/*` and `/sw.js` always pass straight
  through to network.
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
- **Idempotent 👍 / 👎 swipe scheduling.** Swiping right or tapping `👍`
  (`Like this topic`) flies the card right, calls idempotent
  `store.setFeedback(card, "like")` (so going Back and swiping right again keeps
  the card liked without resetting cooldowns or enqueuing duplicate sync ops),
  pauses the card on a resurfacing cooldown (`LIKE_COOLDOWN_DRAWS = 8` draws or
  `LIKE_COOLDOWN_MS = 20 min` locally; `LIKE_COOLDOWN_MS` on the server draw)
  before resurfacing with higher weight, and advances via `store.goForward()`.
  Swiping left or tapping `👎` (`Pass on this topic`) flies the card left,
  records `dislike`, suppresses exact/signature/`>= 0.65` Jaccard-similar
  openers, and advances. Returning via Back (`Previous topic` or
  `ArrowUp`/`Backspace`) displays a calm read-only `Liked` or `Passed` status
  pill on `TopicCard` and reflects `aria-pressed="true"` on the matching bottom
  action button. Offline actions queue idempotent events and replay via
  `POST /api/feedback/sync` on reconnect.
- **User Style Persona & balanced exploration.** Once `totalLikes + totalDislikes >= 2`,
  `inferUserPersona` computes a concise summary (`<= 38` chars) shown in
  `.persona-bar` with an unobtrusive `Reset` button. Both local offline ranking
  and online AI prompts follow the **Balanced Conversational-Cue + Divergent
  Exploration Rule**: live audio/transcript context is treated as a
  conversational clue rather than a rigid fence (`buildListenPrompt` balances
  1–2 context-grounded bridges with 1–2 persona/tone-guided serendipitous
  pivots, and `scheduler.ts` enforces `EXPLORATION_FLOOR_WEIGHT = 0.55` so
  non-avoided fresh packs always retain real discovery probability).

### The deck, keyboard shortcuts, and continuous ambient listening

- **Back walks history; forward walks forward and draws at the leading edge.**
  Changing `Fun` / `Real` resets the deck under the new tone.
- **Desktop keyboard shortcuts.** `ArrowRight` likes and flies right to the next
  card; `ArrowLeft` passes and flies left to the next card; `ArrowUp` or
  `Backspace` goes back; `ArrowDown` or `Space` advances neutrally without
  recording feedback (`Space` yields to native activation whenever a button or
  interactive control has focus, and shortcuts no-op while a drag is active).
- **Continuous ambient listening.** Zero Listen/Record button anywhere on
  screen. `createAmbientController` skips silent windows via `SpeechMonitor`,
  pauses cleanly while offline (`setOnline(false)` without backoff penalties,
  resuming on `setOnline(true)`), defers incoming cards while a drag or fly-out
  animation is active (`dragRef.current !== null || busy.current`), forwards
  `userPersona`, `dislikedOpeners`, and `cooldownOpeners` from
  `store.getAiContext()` to `/api/listen/suggest`, and delivers suggestions into
  `store.ingestAmbientSuggestions(...)`.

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
- **WebKit synthetic touch events.** `new Touch(...)` throws `Illegal constructor`
  in WebKit; dispatch `new Event(type, { bubbles: true, cancelable: true })` with
  `Object.defineProperty` for `changedTouches`, `touches`, and `targetTouches`.
- **The e2e store is shared across parallel specs, and WebKit SW bypasses `page.route`.**
  `playwright.config.ts` defaults to `serviceWorkers: "block"` so `page.route`
  interception works reliably on WebKit (`[phone]`) and Chromium (`[desktop]`),
  while real `/sw.js` registration and offline `page.reload()` run under
  `serviceWorkers: "allow"` on Chromium in `offline.spec.ts`. Specs testing
  likes/dislikes or offline sync must intercept `/api/feedback/sync`,
  `/api/marks`, and `/api/catalog` so parallel `pick.spec.ts` pool-count checks
  remain isolated.
- **`.html` is not servable from `web/dist`.** `/` is served through the module
  page table; `/sw.js` is served by `serveStatic` with `Cache-Control: no-cache`.
