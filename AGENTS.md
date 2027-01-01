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
   diff -u AGENTS.md CLAUDE.md && pnpm typecheck && pnpm check && pnpm lint && pnpm test && pnpm build && pnpm test:e2e
   ```
   Playwright E2E (`pnpm test:e2e`) must pass on both **iPhone 14 WebKit**
   (`[phone]`) and **Desktop Chrome** (`[desktop]`), covering pure 1:1 vertical
   paper-shift-up gestures, zero buttons/links/stamps/tags/hints/small text,
   `0px` mobile/landscape/desktop document overflow, implicit visible dwell +
   live room-audio engagement steering, silent offline Data Layer +
   `chat-book-shell-v3` fast-timeout Service Worker reload, lie-fi /
   captive-portal auto-reconnect, English-only migration, and reconnect sync.
3. **2-Round Factory-Style Cold-Start Multi-Lens Review (`0 P0 / 0 P1`):**
   Before pushing, run two fresh cold-start review rounds across independent
   lenses (mobile gestures/iOS Safari, UI/offline/poor-net/persona invariants,
   and tests/public-repo hygiene). Fix every verified P0/P1 finding and re-run
   full verification until Round 2 passes with **`0 P0 / 0 P1`**.
4. **Public-repo hygiene:** This is a **public** repository. Verify repo-local
   `.git/config` sets `user.email` to a GitHub noreply address
   (`@users.noreply.github.com`), zero corporate references, zero personal
   emails, zero hardcoded cloud project IDs or secrets in tracked or untracked
   files, zero new runtime npm dependencies beyond `minimist`, and **never**
   include `Co-Authored-By:` AI trailers in commit messages.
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

- **`/` deals a sheet on load.** No landing screen, no menu, no "start" button.
  If you find yourself adding a step before the first topic appears, don't.
- **Full-screen movable sheet of writing paper (`100vw × 100dvh`), zero chrome,
  zero explicit like/unlike UX.** The entire viewport IS the warm sheet of
  writing paper: `.wrap.pick`, `.pick-card`, `.deal`, and `article.topic` fill
  `100vw × 100dvh` edge-to-edge with `border: none`, `border-radius: 0`,
  `box-shadow: none`, `overscroll-behavior: none`, safe-area internal padding
  only, and both `html, body` `background-color` and `<meta name="theme-color">`
  matched directly to `--paper` (`#fffdf8` light / `#1c1a16` dark) so the mobile
  status bar blends invisibly into the resting sheet. `article.topic` uses
  `overflow-x: hidden; overflow-y: auto; overscroll-behavior-y: contain` around
  an auto-margin `.topic-body` (`margin: auto`) with short-viewport scaling
  (`@media (max-height: 420px)` tightening vertical padding floor to `20px` and
  `line-height: 33px` on both `.topic`/`.opener` and `.underlay-sheet`/`.underlay-opener`)
  and desktop font scaling gated on `@media (min-width: 720px) and (min-height: 540px)`
  so normal cards fit with `0px` overflow across `390×844`, `844×390`, `844×320`,
  and `1280×800`, while extreme zoom or extra-long copy never clips top or bottom
  lines. At rest strictly one crisp sheet is
  visible (`.underlay-sheet` stays `visibility: hidden; opacity: 0;
  aria-hidden="true"`), while active upward dragging glides the opaque top
  `--paper` sheet straight up (`opacity: 1`, zero tilt, zero horizontal shift)
  with a GPU-composited bottom-edge `::before` shadow (`--edge-alpha`) to reveal
  the real pre-staged upcoming English sheet (`snapshot.peekCard`) underneath
  before zero-flash promotion on commit. There are **zero** `<button>` elements,
  **zero** `<a>` links, **zero** `.swipe-stamp` elements or thumbs-up/down icons
  anywhere in the DOM, **zero** visible headers or subtitles (only a 1px
  `.sr-only` `<h1>Chat Book</h1>` landmark), **zero** topic labels/tags/pills
  (no `.from`, `.source`, `.emoji`, `.status-pill`, or `.ai-tag`), and **zero**
  instructions, counters, persona bars, mic hints, or error banners on screen.
- **Pure 1:1 Vertical Paper-Shift-Up on `.pick-card` with `touch-action: pan-x`
  and `EDGE_GUARD_PX = 24`.** Touch and direct (`mouse` / `pen`) pointer drag
  listeners are scoped to `.pick-card` with `touch-action: pan-x` so vertical
  gestures drive paper shifts without horizontal Tinder swiping (and when
  `article.topic` genuinely overflows under extreme zoom, boundary-aware touch
  mode scrolls `topic.scrollTop` first before engaging paper shift at the
  top/bottom scroll boundaries), and touch starts within `24px`
  of the left or right viewport edge are ignored so iOS Safari's edge
  Back/Forward gesture stays conflict-free. After `AXIS_PX = 8`, axis lock
  requires clear vertical intent (`|dy| > |dx|`; horizontal drags release the
  gesture untouched). Dragging upward (`dy < 0`) moves the full-screen sheet 1:1
  vertically (`translate3d(0, dy, 0)`, zero X translation, zero rotation, solid
  `opacity: 1`) while revealing `.underlay-sheet` underneath, and commits
  **Shift Up (next sheet)** at `dy <= -68` (`SHIFT_COMMIT_PX = 68`) or an upward
  flick (`dy <= -30 && vy <= -0.38`, `FLICK_MIN_PX = 30`, `FLICK_MIN_VY = 0.38`),
  vetoing commit on opposing reverse-downward flicks (`vy >= 0.25`,
  `REVERSE_CANCEL_VY = 0.25`), gliding off the top (`-(innerHeight + 80)px`,
  clearing `.deal::before`'s cast shadow over `EXIT_MS = 230`), marking
  `.underlay-sheet` `inert`, and resetting `.deal` / `.underlay-sheet`
  synchronously in `useLayoutEffect` for zero-flash promotion
  (including when `currentKey` stays unchanged at `MAX_DECK_HISTORY = 40`).
  Dragging downward (`dy > 0`) when `deck.at > 0` commits **Back** at `dy >= 68`
  or `dy >= 30 && vy >= 0.38` (vetoed if `vy <= -0.25`), snapping the drag and
  entering the previous sheet immediately via `enterRise()` (`ENTER_MS = 180`,
  zero blank-paper flash), or applies gentle elastic resistance
  (`Math.min(36, dy * 0.18)`) and springs back (`SPRING_MS = 240`)
  at `deck.at === 0`.
- **Nothing on the page overflows the document viewport.** `html`, `body`,
  `#app`, `.wrap.pick`, `.pick-card`, and `.deal` maintain `0px` horizontal and
  vertical document scroll overflow across iPhone 14 (`390×844`), landscape
  phone (`844×390` and `844×320`), and Desktop (`1280×800`).
- **All topics unified to natural spoken English.** Every seeded notebook pack,
  every bundled starter card (`fallbackCatalog.ts`), and every AI-generated
  ambient card (`opener`, `followups`, and `heard`) MUST be written in natural,
  idiomatic spoken **English** regardless of what language is spoken in the
  room. `parseModelSuggestions` defensively drops any non-English/CJK cards or
  follow-ups and sanitizes non-English `heard` strings; `loadPersistedState`
  automatically purges any legacy cached non-English/CJK cards and migrates any
  legacy persisted `lastTone` filter back to `null` in `chatbook:v2:state` on
  load; and `store.ingestAmbientSuggestions`, `store.getAiContext`, and
  cold-cache `/api/pick` fallbacks reject or strip non-English strings so
  non-English topics never resurface.
- **`opener` is a sentence you read aloud to the room** — never a subject
  heading, never an interview question, and never a round. The card asks once,
  to the air, and is then left alone — anyone can pick it up, anyone can let it
  pass. The three tests are written out at the top of `scripts/seed.mts`.
- **Single opener only — zero follow-up small text.** Both `TopicCard.tsx` and
  the pre-staged `.underlay-sheet` render ONLY the single centered English
  `<p className="opener">` (`25px/37px` mobile, `30px/44px` desktop) with zero
  `.next` / `.underlay-next` follow-up bullets or small print anywhere on screen.
- **Randomized seed draws & per-user anti-repeat `shown` history.** Every open
  draws randomly from never-shown eligible seed topics first (checking both
  `shown[ref]` and `shownOpeners[sig]`), and only after every eligible card has
  been shown rotates randomly within the least-recently-shown bucket (~oldest
  35%, min 3 cards) while preserving soft skip attenuation and engagement rest
  cooldowns. Display history is recorded ONLY when a card actually becomes
  visible (never for `peekCard` underlay or `goBack()`), persisted locally in
  `chatbook:v2:state` (`shown`, `shownOpeners`, `pendingShown`, opaque
  `userKey` for shared-browser user isolation), and synced per signed-in user
  via `kind: "shown"` in `POST /api/feedback/sync` into
  `marks/shown/<24hex-sha256-of-requestUser>.json` (hydrated by
  `GET /api/catalog` and honored in `GET /api/pick`).

## Architecture

Same shape as the sibling `money-diary`, deliberately.

- `src/core/` — storage (`ObjectStore`: local FS, GCS and S3), auth, http, cache,
  marks (`liked`, `disliked`, bounded `feedback`, idempotent `processedEventIds`,
  plus per-user `shown` history under `marks/shown/<24hex-sha256>.json` via
  `userKeyOf`, `loadUserShown`, `recordUserShownBatch`), refs, the Firestore
  engagement history, and the module contract. Imports no module.
- `src/modules/<id>/` — `pick` (`/`, `/api/pick`, `/api/catalog`), `notebook`,
  `marks` (`/api/marks`, `/api/feedback/sync`), `listen` (`/api/listen/status`,
  `/api/listen/suggest`). Only `pick` has a page.
- `src/server/` — `node:http`. Authenticate, find the route, call it.
- `client/public/sw.js` — IAP- and captive-portal-safe Service Worker caching
  the app shell (`chat-book-shell-v3`). Navigation races network against a fast
  `1200ms` timeout when a valid cached `/` shell exists (letting bounded `6000ms`
  background revalidation finish inside `event.waitUntil`) and caches **only**
  `res.status === 200 && res.type === "basic" && !res.redirected` HTML verified
  against the authentic Chat Book DOM sentinel (`id="app"` + `Chat Book`) —
  never `302` IAP redirects, captive-portal HTML login pages, `401`, `403`, or
  `5xx`; `/assets/*` is cache-first with MIME-by-extension verification
  (`isCacheableAsset`, paired with `X-Content-Type-Options: nosniff` from
  `serveStatic`); background `/` revalidation (`verifyAndCacheHtmlShell`) fetches
  and MIME-verifies referenced `/assets/*` bundles before committing `"/"`;
  `/api/*`, `/sw.js`, `/__gcp_iap/*`, and `?gcp-iap-mode=*` always pass
  straight through to network.
- `client/src/lib/api.ts` — `redirect: "manual"` mapping `opaqueredirect` and
  `3xx` responses to `401` `ApiHttpError` without reloading, Safari-safe
  bounded `AbortController` timeouts active through `res.json()` body reads
  (`DEFAULT_API_TIMEOUTS`: `getCatalog` 8s, `syncFeedback` 8s, `getListenStatus`
  6s, `suggestFromAudio` 15s, `getPick` 6s, `setMark` 8s), `reloadOn401: false`
  default (`setMark` opts in explicitly), `Retry-After` parsing, and
  `Content-Type` + payload validation throwing `PoorNetworkError` /
  `NetworkTimeoutError` (`isTransientNetworkError`, `isCallerAbortError`,
  `isAuthError`, `isPoisonPillError`).
- `client/src/data/` — strict React-free Data, Dwell & Audio Steering,
  Poor-Network & Offline Sync Layer (`types.ts`, `dwell.ts`,
  `fallbackCatalog.ts`, `storage.ts`, `persona.ts`, `scheduler.ts`, `store.ts`).
- `client/src/pages/Pick.tsx` & `client/src/components/TopicCard.tsx` — strict
  Presentation Layer. **Never** call `getPick`, `setMark`, `getCatalog`, or
  `fetch` directly from `Pick.tsx` or `TopicCard.tsx`; consume only
  `createChatBookStore` and `createAmbientController`.

**Runtime dependencies: one** (`minimist`). React compiles into `web/dist` at
build time. Keep zero new runtime dependencies.

### v2 Silent Offline & Poor-Network Data Layer, Implicit Dwell + Room-Audio Steering & Style Persona

- **0ms imperceptible foreground & bundled English starter deck.**
  `createChatBookStore` deals synchronously in `0ms` from persisted
  `chatbook:v2:state` on warm devices. On brand-new cold devices
  (`persisted.catalog.length === 0`), it deals synchronously in `0ms` from
  `BUNDLED_FALLBACK_CATALOG` (`fallbackCatalog.ts`, 12 curated English
  `builtin:*` cards) when offline, or after a `250ms` (`DEFAULT_COLD_START_GRACE_MS`)
  grace window if `GET /api/catalog` is slow, hanging, or failing — so the user
  never stares at a blank screen on 2G, lie-fi, or captive Wi-Fi. `builtin:*`
  implicit signals update local suppression, cooldowns, and persona immediately
  without entering `pendingSync`, and when `/api/catalog` hydrates in the
  background it silently upgrades upcoming draws (including `snapshot.peekCard`)
  without snapping or replacing the active sheet on screen.
- **Single-flight connectivity coordinator & durable outbox.** Store hydration,
  implicit engagement sync, and ambient listening share one connectivity state
  machine (`online | degraded | probing | auth_paused`) via
  `store.reportNetworkDegraded()` and `store.probeReconnect()`. Transient errors
  (`isTransientNetworkError`: timeout, `TypeError`, `408`/`429`/`5xx`,
  captive-portal HTML/malformed JSON) flip `online = false` (`degraded`)
  silently with zero `.err` UI, pause timers while `document.hidden` is true,
  and probe `/api/catalog` via single-flight Full-Jitter exponential backoff
  (`3s -> 60s`, `[min(200ms, 20% * cap), cap]` floor) plus `250ms`-debounced
  wakeups on `window` `online` (probing `/api/catalog` before flipping
  `online = true`), `document` `visibilitychange` (visible), `window`
  `pageshow`, and guarded `navigator.connection` `change`. `flushPendingSync`
  pauses without dropping items on `401`/`403` (`auth_paused`), isolates and
  drops permanent `4xx` poison-pill events, and fires a standalone bounded
  `keepalive: true` (`<= 20` events, `<= 16 KiB`) flush on
  `visibilitychange(hidden)` and `pagehide` (bypassing stuck non-keepalive
  flushes even while `degraded` or `probing`) so engagement marks survive
  immediate phone lock. `computePeekCard` and `dealLocalIntoDeck` exclude
  `currentRef` to prevent back-to-back self-repeat.
- **Implicit visible dwell-time + live room-audio engagement steering
  (`client/src/data/dwell.ts`, `store.ts`).** There are zero explicit like/unlike
  controls anywhere in the UI. Instead, `store.ts` maintains a visible-only
  leading-edge monotonic stopwatch (`performance.now()`, or injected `deps.now`
  in tests) for the active sheet, pausing whenever `document.hidden` is true,
  on `pagehide`, or while `setInteractionLocked(true)` is active (during paper
  drag, spring-back, and `EXIT_MS` fly-out), and resuming only when both
  `documentVisible` and `!interactionLocked` hold so neither a locked phone nor
  a held drag accumulates false dwell. When `createAmbientController` confirms
  room speech (`onSpeechDetected` — fired immediately when `SpeechMonitor` VAD
  measures speech, or after non-quiet server confirmation when `SpeechMonitor`
  fails open unmeasured), `store.recordAmbientSpeech()`
  marks `audioHeardOnCard = true` and opportunistically settles positive
  engagement in the background once visible dwell reaches
  `ENGAGE_WITH_AUDIO_MIN_MS = 8_000` (without auto-turning the sheet or
  invalidating the pre-staged `stagedLead` underlay). When the user shifts the
  leading-edge sheet up (`store.goForward()` / `store.advanceWithDwell()`),
  `classifyCardDwell(visibleMs, audioHeardOnCard)` classifies unsettled cards:
  - **Quick skip (`visibleMs < 3_500` and `!audioHeardOnCard`)**: records
    implicit `"dislike"`, softly attenuating exact (`DISLIKE_CARD_WEIGHT = 0.22`)
    and `>= 0.65` similar (`SIMILAR_DISLIKE_WEIGHT = 0.48`) openers without
    absolute `0%` bans.
  - **Neutral middle zone (`3_500..14_000ms` without speech, or `< 8_000ms` with
    speech)**: records no feedback and causes zero artificial taste shift.
  - **Sustained engagement (`visibleMs >= 14_000`, or `audioHeardOnCard &&
    visibleMs >= 8_000`)**: records idempotent implicit `"like"`, resting the
    card smoothly from `LIKED_FRESH_WEIGHT = 0.18` up to
    `LIKED_STEADY_WEIGHT = 1.42` (`0.20` -> `1.5` on server, tolerating clock
    skew up to `60s`) over `LIKE_COOLDOWN_DRAWS = 8` /
    `LIKE_COOLDOWN_MS = 20 min` via a smoothstep curve.
  Walking backward (`goBack()`), stepping forward across already-visited
  history cards (`deck.at < deck.cards.length - 1`), and background deck
  sanitization (`purgeNonEnglishFromDeck()`) preserve the leading-edge card's
  dwell state and never classify history navigation as a skip; preserving
  `stagedLead` across implicit settlement ensures `.underlay-sheet` promotes
  with zero text swap or flash. Offline signals queue idempotent events and
  replay via `POST /api/feedback/sync` on reconnect.
- **Silent User Style Persona & laterally divergent ambient-voice undercurrent.**
  Once `totalLikes + totalDislikes >= 2`, `inferUserPersona` computes a
  cumulative style profile silently in `chatbook:v2:state` (never rendered on
  screen), accumulating case-insensitive `themeScores`/`styleScores` and scoring
  cards with smooth `Math.tanh` curves bounded in `[0.65, 1.45]`
  (`EXPLORATION_FLOOR_WEIGHT = 0.72`). Incoming ambient audio cards are **never**
  spliced as a fixed N-card block onto `deck.cards[deck.at + 1..3]`; instead,
  `ingestAmbientSuggestions` folds them into `persisted.aiBank` with arrival
  timestamps (`aiMeta`, exponential half-life `25 min`) and records rolling
  English `ambientCues` (half-life `30 min`) that gently dampen seed cards
  overlapping recent literal discussion keywords (`0.78x–1.0x`, encouraging
  fresh divergence). `selectNextLocalCard` wraps `seedPool` independently of
  `aiBank` and blends `aiBank` under a soft decaying probability share
  (`MAX_AMBIENT_POOL_SHARE = 0.20`, damped by `AI_CONSECUTIVE_DAMPING = 0.35`
  back-to-back), while `buildListenPrompt` (`temperature: 0.9`) uses implicit
  dwell/audio cues (*"Topics where the table paused and talked"* and *"Topics
  shifted past quickly"*), forbids echoing the current subject, and steers at
  least 2 of 3 suggestions into fresh life domains plus 1 oblique two-hop
  lateral leap.

### The deck, keyboard shortcuts, and continuous ambient listening

- **Back walks history; forward shifts up and draws at the leading edge.**
- **Desktop keyboard shortcuts.** `ArrowDown`, `Space`, or `ArrowRight` shifts
  the active sheet up to the next topic (evaluating leading-edge visible dwell);
  `ArrowUp`, `Backspace`, or `ArrowLeft` goes back neutrally (shortcuts no-op
  while a drag or sheet transition is active).
- **Silent, connectivity-gated continuous ambient listening.** Zero Listen/Record
  button and zero `.mic-hint` banner anywhere on screen (explicit mic denial
  degrades silently leaving the sheet untouched; iOS Safari gesture-gated
  autoplay recovers on the user's first natural tap or swipe on the sheet).
  `createAmbientController` skips measured-silent windows via `SpeechMonitor`,
  notifies `onSpeechDetected` -> `store.recordAmbientSpeech()` immediately when
  local VAD measures speech (`activity.measured && activity.hasSpeech`) or after
  `/api/listen/suggest` confirms non-quiet speech (`!result.quiet &&
  result.cards.length > 0`) under unmeasured fail-open, encodes compact
  `~20 kbps` speech windows
  (with a `+3000ms` post-`stop()` hang watchdog in `recordAudioWindow`),
  notifies the store via `onAuthPaused` -> `store.reportAuthPaused()` on
  `401`/`403`/`opaqueredirect` (zero retry timers) and via `onNetworkDegraded`
  on transient failures so mic capture tears down immediately while
  degraded/offline, retries `getListenStatus()` automatically on
  `setOnline(true)` even if the app cold-launched offline in a subway, defers
  incoming cards while a drag or shift animation is active
  (`dragRef.current !== null || busy.current`, flushing immediately on release
  or `window` `blur`), **never** auto-turns or replaces an active displayed
  sheet and **never** forces a fixed N-card voice block onto `deck.cards`
  (incoming English cards + decaying `ambientCues` fold silently into the
  unified background pool, populating slot 0 only if the deck is empty),
  forwards English-only `userPersona`, `dislikedOpeners`, `cooldownOpeners`,
  and recently shown `recentOpeners` from `store.getAiContext()` to
  `/api/listen/suggest`, and delivers English suggestions into
  `store.ingestAmbientSuggestions(...)`.

### Storage & Firestore engagement history

`GCS_BUCKET` → Cloud Storage; `S3_BUCKET` → S3 (`sigv4.ts`); neither → `data/`.
`marks/index.json` is serialised in-process by `writeQueue` and normalizes both
legacy `{ liked: string[] }` and `{ liked: Record<string, string> }` files.
`core/firestore.ts` (`recordLike`) is awaited (never detached, because Cloud Run
throttles CPU after response) and never rejects; `requestUser` trusts
`x-goog-authenticated-user-email` **only** when `iapEnabled()` is true.

## Gotchas

- **A freshly-pushed pack is invisible for up to 10 minutes.** `?fresh=1` on any
  URL drops the in-memory cache.
- **Server `pnpm typecheck` compiles `src/test/e2e/*.spec.ts` under `lib: ["ES2022"]` (no DOM, `NodeNext`).**
  Use `.js` relative import specifiers (e.g. `./helpers.js`) and declare narrow
  local browser types inside `*.spec.ts` rather than widening `tsconfig.json`'s
  `lib`.
- **Keyboard shift-up animates over `EXIT_MS = 230ms` unless reduced motion is active.**
  Under full motion, `commitShiftUp()` locks `busy.current` during the `230ms`
  upward glide before promoting the next sheet; E2E tests running tight multi-step
  keyboard loops should either `await expect(opener).not.toHaveText(prev)`
  between presses or enable `page.emulateMedia({ reducedMotion: "reduce" })`.
- **WebKit synthetic touch events.** `new Touch(...)` throws `Illegal constructor`
  in WebKit; dispatch `new Event(type, { bubbles: true, cancelable: true })` with
  `Object.defineProperty` for `changedTouches`, `touches`, and `targetTouches`.
- **The e2e store is shared across parallel specs, and WebKit SW bypasses `page.route`.**
  `playwright.config.ts` defaults to `serviceWorkers: "block"` so `page.route`
  interception works reliably on WebKit (`[phone]`) and Chromium (`[desktop]`),
  while real `/sw.js` (`chat-book-shell-v3`) registration, `1.2s` fast-timeout
  navigation fallback, captive-portal cache protection, and offline
  `page.reload()` run under `serviceWorkers: "allow"` on Chromium in
  `offline.spec.ts`. Because every page load now syncs per-user `shown` events,
  all Playwright specs must isolate `/api/catalog`, `/api/feedback/sync`, and
  `/api/marks` (via `src/test/e2e/helpers.ts` `isolateTestState`) so parallel
  workers never pollute `marks/index.json` or `marks/shown/<userKey>.json`.
- **`.html` is not servable from `web/dist`.** `/` is served through the module
  page table; `/sw.js` is served by `serveStatic` with `Cache-Control: no-cache`.
