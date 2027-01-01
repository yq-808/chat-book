# Chat Book

Something to say when the table goes quiet.

Open it and the entire screen is a warm sheet of writing paper (`100vw × 100dvh`)
with a single English sentence already written on it — not a subject like
"travel", and not a card framed by borders, tags, buttons, stamps, or small
print, just one sentence you can read out to a group. Swipe **up** and the
entire sheet of paper shifts 1:1 upward with your thumb, casts a subtle
bottom-edge shadow over the real upcoming sheet of ink-on-paper pre-staged
underneath, and glides cleanly off the top of the screen; swipe **down** to
bring back the previous sheet.

```
  Anything from this week that's still
  on your mind?
```

Pure paper and crisp ink, and that is the whole screen: zero buttons, zero
links, zero headers, zero like/unlike icons or stamps, zero topic labels or
badges, zero instructions, zero follow-up small text. Swipe up or down anywhere
on the sheet (with a `24px` screen-edge guard on `.pick-card`,
`touch-action: pan-x`, and `overscroll-behavior: none` so iOS Safari's edge
Back/Forward swipe stays untouched without rubber-band bounce), while every data
update runs silently in the background.

There is no explicit like or unlike button and no left/right rating gesture.
Instead, Chat Book steers silently from **how long a sheet stays visibly on the
table and what it hears in the room**:

- **Shifted past quickly (`< 3.5s` visible, no room speech)**: softly attenuates
  that opener (and closely phrased variants) in the background without ever
  hard-banning a topic.
- **Read and moved on (`3.5s–14s` visible, no room speech)**: completely neutral
  — zero artificial taste drift.
- **Paused to talk (`>= 14s` visible reading, or `>= 8s` visible reading with
  live room speech detected)**: records positive engagement silently, resting
  that specific topic right away and smoothly tilting future draws toward
  matching conversational styles. Locking your phone or backgrounding the tab
  pauses the visible stopwatch immediately so an idle screen never counts as
  engagement, and swiping back (`goBack`) never triggers a skip.

When `GEMINI_API_KEY` is configured, Chat Book listens continuously in the
background with no Listen button and no status banner. Silent windows are
skipped locally, quiet rooms leave the screen alone, and fresh ideas never
auto-turn the visible sheet or hijack the next fixed 2–3 swipes. Instead,
ambient audio combines with visible dwell engagement to exert a **continuous,
subtle, laterally divergent undercurrent** over time: Gemini draws subtle mood
inspiration from topics where the table paused and talked while leaning gently
away from framing shifted past quickly, avoids re-asking about the exact topic
already on the table (jumping at least 2 of 3 suggestions into fresh life
domains and keeping the 3rd an oblique two-hop leap), folds incoming English
cards into the unified background pool with smooth recency decay and a soft
probabilistic share cap (`<= 20%` baseline, damped back-to-back), and lets
decaying room cues gently nudge overlapping seed cards slightly down
(`0.78x–1.0x`) so upcoming topics keep branching into fresh territory. Every
generated topic (`opener` and `heard`) is written in **natural, idiomatic spoken
English** regardless of what language is spoken at the table, with defensive
non-English/CJK filtering and automatic `localStorage` migration purging any
legacy cached non-English cards.

On a laptop you can drag the sheet vertically with a mouse or use the keyboard
(`↓`, `Space`, or `→` shifts the sheet up to the next topic; `↑`, `Backspace`,
or `←` brings back the previous sheet).

## Asked once, of nobody in particular

Every opener here has to work on a group of four or five, and that rules out
most of what a conversation-starter list usually contains. "What do you remember
about the first time we met?" is a fine question and a dead card: it seats
everybody else in the room as an audience while two people talk.

Writing for a group is not the same as writing for a party, though, and that is
the harder half. *Everyone go round, smallest wins* has appointed a host and
handed each person a turn they now have to take — a game rather than a
conversation, and the cost of it lands on whoever at that table did not want a
turn.

So a card asks once, to the air, and then leaves it there. Anyone can pick it
up, anyone can let it pass, and it is worth more than one answer.

## What's in it

**Packs** are the shelf — themed sets of English topics: Rescue, Warm-ups, Right
now, Memory lane, Hypotheticals, Deep cuts, Opinions, Work. Eight of them,
seventy-five topics, seeded by `pnpm seed`. Every time you open Chat Book, it
deals randomly from topics you haven't seen yet and records per-user shown
history (both locally in `localStorage` and per signed-in user via an opaque
hash under `marks/shown/<userKey>.json` on the server, synced silently in the
background) so previously displayed questions stay out of your way until you
have cycled through the pool, then rotate from the least-recently-shown bucket.

**Implicit dwell + room-audio steering & style persona** work across every sheet
(notebook, bundled starter, and AI alike) purely in the background as a
continuous, subtle drift rather than hard rules. Shifting past a sheet quickly
(`< 3.5s` without room speech) softly attenuates that card (`0.22x`) and closely
phrased variants (`0.48x`) rather than banning them forever. Pausing to talk
about a sheet (`>= 14s` visible dwell, or `>= 8s` visible dwell when room speech
is detected) records positive engagement idempotently, rests that topic gently
at low weight right away (`0.18x`), and smoothly ramps it back up (`1.42x`) over
time rather than jumping on a binary cliff. Cumulative implicit signals gently
tilt a `tanh`-smoothed style profile (`0.65x–1.45x`) in the background so fresh
themes always remain discoverable.

**Imperceptible poor-network, lie-fi, captive-portal & offline resilience.**
Chat Book is built for basement pubs, subway tunnels, flaky 2G, and hotel or
airport captive Wi-Fi where `navigator.onLine` lies:

- **0ms bundled English starter deck (`client/src/data/fallbackCatalog.ts`)**:
  Warm devices deal from persisted `localStorage` in `0ms`; brand-new cold
  devices deal immediately from a 12-card built-in English starter deck (`builtin:*`
  local-only refs) when offline or after an imperceptible `250ms` grace window
  if `/api/catalog` is slow or hijacked, then silently upgrade upcoming draws
  once `/api/catalog` hydrates without snapping the active sheet.
- **1.2s fast-timeout Service Worker app shell (`client/public/sw.js`, `chat-book-shell-v3`)**:
  Races HTML navigations against `1200ms` when a cached shell exists — serving
  the cached shell immediately on slow, offline, or captive-portal loads (verified
  against an authentic app-shell HTML sentinel so café login pages and `302` IAP
  redirects can never poison the cache). Static `/assets/*` bundles enforce
  MIME-by-extension validation (`isCacheableAsset`) paired with
  `X-Content-Type-Options: nosniff` from `serveStatic`, and background `/`
  revalidation (`verifyAndCacheHtmlShell`) fetches and MIME-verifies any new
  referenced `/assets/*` bundles before committing the updated HTML shell.
- **Bounded API timeouts & captive-portal detection (`client/src/lib/api.ts`)**:
  Every request passes `redirect: "manual"` (mapping `opaqueredirect` and `3xx`
  redirects directly to `401` `ApiHttpError` without reloading) and runs under a
  Safari-safe `AbortController` timeout active through body JSON reads
  (`getCatalog` 8s, `syncFeedback` 8s, `getListenStatus` 6s, `suggestFromAudio`
  15s, `getPick` 6s) with `reloadOn401: false` by default (`setMark` opts in).
  Spoofed `200 text/html` captive portals and malformed JSON raise typed
  `PoorNetworkError` / `NetworkTimeoutError` classifications.
- **Single-flight background auto-reconnect & durable outbox (`client/src/data/store.ts`, `client/src/lib/ambient.ts`)**:
  Store hydration, implicit engagement sync, and ambient listening share one
  connectivity state machine (`online | degraded | probing | auth_paused`). Any
  transient network failure pauses ambient mic capture immediately, while
  `401`/`403` auth errors route through `onAuthPaused` / `store.reportAuthPaused()`
  with zero background retry polling. Reconnect probes `/api/catalog` with
  Full-Jitter exponential backoff (`3s -> 60s`, `[min(200ms, 20% * cap), cap]`
  floor) plus `250ms`-debounced wake probes on `online` (verifying
  `/api/catalog` before marking online), `visibilitychange`, `pageshow`, and
  `navigator.connection` `change`. Permanent `4xx` poison-pill events are
  isolated from the outbox; `visibilitychange(hidden)` / `pagehide` immediately
  fire a standalone bounded `keepalive: true` (`<= 20` events, `<= 16 KiB`)
  batch even if a non-keepalive flush is stuck or connectivity is `degraded`,
  and real connectivity recovery automatically re-checks `getListenStatus()` and
  replays `pendingSync`.

## Running it

```bash
pnpm install
pnpm seed        # writes a starter notebook into data/
pnpm dev:api     # the JSON API on :4321
pnpm dev         # the page on :5173, proxying /api to the above
```

Then open <http://localhost:5173>. No credentials, no bucket, no account, not
even a `.env` — with no bucket configured the notebook is just `data/` on disk.

There's a CLI too, which is the fastest way to see it working:

```bash
pnpm pick                      # deal one
pnpm pick -- --tone fun        # only the light ones
pnpm pick -- --depth deep      # only the heavy ones — the finer grade
pnpm pick -- --pack rescue     # from one pack
pnpm packs                     # what's on the shelf
```

## Writing the notebook

The content is JSON files under `data/packs/`, edited on a laptop and uploaded
ahead of time. There is deliberately no editor in the app: composing a good
opener is slow and considered, and the app's job is the exact opposite — hand
you one instantly. Those are different tools.

`data/packs/<id>.json`:

```json
{
  "title": "Rescue",
  "blurb": "The room's gone quiet. Ask one of these and let whoever wants it take it.",
  "emoji": "🛟",
  "topics": [
    {
      "id": "small-good",
      "depth": "light",
      "opener": "Something small that's gone right lately — anyone got one?",
      "followups": ["Would you have noticed it a year ago?", "Anyone else keep track?"]
    }
  ]
}
```

Notes on the shape:

- **`opener` is the English sentence you say**, out loud, to the room and to
  nobody in particular. Not a heading, and not a turn handed round. If the sheet
  still needs translating into words while five people are looking at you, it
  has failed.
- **`id` comes from the filename**, not the body — the file's location is what
  every mark is keyed on.
- **`depth`** is `light` / `medium` / `deep`. Unstated means `medium`.
- A pack that will not parse is **reported**, never silently skipped: these files
  are uploaded by hand, so a malformed one is a pack you believe is live.

`data/` is gitignored. It is the content, not the app — and the app is what this
repository is. `scripts/seed.mts` holds the starting set.

## Deploying

Cloud Run, from source, behind Identity-Aware Proxy. Name the target once:

```bash
cp scripts/deploy.env.example scripts/deploy.env   # PROJECT and BUCKET
```

Then the bucket, and the code:

```bash
pnpm deploy                  # local checks, then Cloud Run from source
pnpm deploy -- --content     # push data/packs first, then deploy
pnpm deploy -- --content-only  # just the content
```

`--content` goes through `pnpm push`, not `gcloud storage cp`, so every file is
parsed before it is uploaded — a stray trailing comma reaching the bucket shows
up as a pack that is simply not there, discovered from a phone, in a pub.

For projects without Cloud Build or a separate GCS bucket, `scripts/deploy-iap.sh`
builds a slim `linux/amd64` container locally (compiled `dist/`, `web/dist/`,
freshly seeded starter packs, and `minimist`), pushes it to Artifact Registry,
and deploys straight to Cloud Run behind native `--iap` (configured via
environment variables or a gitignored `scripts/deploy-iap.env`):

```bash
IMAGE=us-central1-docker.pkg.dev/YOUR_PROJECT/apps/chat-book:latest \
RUNTIME_SA=chat-book@YOUR_PROJECT.iam.gserviceaccount.com \
  bash scripts/deploy-iap.sh
```

### The one step that is not in this script

IAP needs an OAuth client, and a project outside an Organization cannot be given
one from the command line: Google shut down the IAP OAuth Admin APIs on 19 March
2026. So the first deployment into a fresh project needs one manual pass, once,
in the console:

1. **Google Auth Platform → Branding** — configure it as *External*, with an app
   name and a support email.
2. **Cloud Run → the service → Security** — set the ingress gate to IAP.
3. Grant yourself access, which the CLI *can* do:

   ```bash
   gcloud iap web add-iam-policy-binding --resource-type=cloud-run      --service=chat-book --region=asia-east1 --project=YOUR_PROJECT      --member="user:you@example.com" --role="roles/iap.httpsResourceAccessor"
   ```

Until step 1 is done, IAP answers every request with `502 Empty Google Account
OAuth client ID(s)/secret(s)`. That is a missing consent screen, not a broken
container — the revision underneath is serving fine.

If you enabled IAP *before* creating the consent screen, the 502 outlives step
1: IAP bound an empty OAuth client at enable time and caches it, and a brand
created afterwards does not backfill it. Make it re-read the brand:

```bash
gcloud run services update chat-book --project YOUR_PROJECT --region asia-east1 --no-iap
gcloud run services update chat-book --project YOUR_PROJECT --region asia-east1 --iap
```

The service stays `--no-allow-unauthenticated` across both, so the off-window
still requires IAM auth rather than opening the site. Reaching for
`--allow-unauthenticated` would clear the 502 by removing the gate entirely,
which is the opposite of the point.

This is not propagation lag — waiting does not fix it, so do not wait for it the
way you would for a fresh project's IAM bindings. Check with:

```bash
curl -s -o /dev/null -w "%{http_code} %{redirect_url}\n" https://YOUR_SERVICE_URL/
```

You want a `302` to `accounts.google.com` carrying a real `client_id=`.

`APP_PASSWORD` is the other way in, and needs no console: HTTP Basic over the
whole site, with the service publicly reachable and the app doing the gating.
Weaker than IAP, and the reason the choice is deliberate rather than defaulted.

`pnpm push` never uploads `marks/`. Those are written by the deployed app as you
use it, so a laptop's copy is always the older one — pushing it would silently
overwrite engagement marks recorded on your phone this week.

A freshly-pushed pack is invisible for up to ten minutes (the read cache). Add
`?fresh=1` to any URL to drop it immediately.

### Storage

Three drivers behind one `ObjectStore` interface, chosen by environment:

| Set | Driver |
| --- | --- |
| neither | `data/` on disk — no credentials, no account |
| `GCS_BUCKET` | Cloud Storage, on the Cloud Run service account |
| `S3_BUCKET` | S3 or anything S3-compatible, on a key pair |

Both buckets set is an error rather than a preference: one of them holds the
marks you have been recording and the other does not, so choosing silently would
decide which of your two notebooks is the real one.

Neither driver uses an SDK. GCS is a handful of authenticated calls against the
JSON API, with a short-lived token from the metadata server — no key material
anywhere. S3 is signed by hand in `src/core/storage/sigv4.ts`, because the
production image installs exactly one runtime dependency and reaching a bucket
is a signed HTTPS request rather than a platform. `sigv4.test.ts` pins the
signer against AWS's own published example.

Setting `S3_ENDPOINT` switches to path-style addressing, which is what every
S3-compatible backend serves — R2, MinIO, Backblaze, LocalStack.

Give an S3 access key a policy scoped to that one bucket: `s3:GetObject`,
`s3:PutObject`, `s3:ListBucket`. That is the whole surface the app uses. The
deployed copy needs no key at all — its service account is granted
`objectAdmin` on one bucket and nothing else.

### Engagement history

Every implicit engagement or quick-skip transition on a notebook `pack:*` topic
appends one document to **Firestore** (including when a quick-skip clears a
previous engagement): who viewed it (the IAP-signed-in Google account), the
topic reference with its pack and topic split out, its current state, and when.
Nothing in the app reads it back — the picker still weights on `marks/index.json`
in the bucket. It is a record to do something with later.

Off unless `FIRESTORE_PROJECT` is set, which means off on a laptop and off in
the test suite. No SDK here either: it is one authenticated POST against the
REST API, sharing the metadata-server token with the storage driver
(`src/core/gcp-token.ts`).

A failed write is logged and swallowed. The mark is the product; losing a row of
history is not worth an error in the holder's face mid-conversation.

The user is read from IAP's `x-goog-authenticated-user-email`, and **only** when
IAP is on — without a proxy in front to sign it, that header is forgeable, so
off-IAP the app records `APP_USER` (or `local`) instead. `auth.test.ts` pins it.

One-off setup, deliberately not in `deploy.sh` — creating a database is not
idempotent:

```bash
gcloud services enable firestore.googleapis.com --project "$PROJECT"
gcloud firestore databases create --location="$REGION" --project "$PROJECT"

# The Cloud Run service account needs to write to it.
gcloud projects add-iam-policy-binding "$PROJECT" \
  --member="serviceAccount:$(gcloud run services describe chat-book \
    --region "$REGION" --project "$PROJECT" \
    --format='value(spec.template.spec.serviceAccountName)')" \
  --role="roles/datastore.user"
```

`deploy.sh` then passes `FIRESTORE_PROJECT` on every deploy, with
`--update-env-vars` so the existing `GCS_BUCKET` and `IAP_ENABLED` survive.

### Access

Set `IAP_ENABLED=true` (behind Identity-Aware Proxy) or `APP_PASSWORD`. On Cloud
Run the server **refuses to start** with neither. It is your notebook and the
marks in it are a record of what you have actually said to people; that is not
something to leave open to the internet because a flag was easy to forget.

## How it's put together

Same shape as its sibling `money-diary`, and for the same reasons.

```
src/
  core/          storage (local + GCS + S3), auth, http, cache, marks, module contract
  modules/       pick · notebook · marks · listen
  server/        node:http host — authenticate, find the route, call it
  cli/           argv -> the same module commands
client/
  public/sw.js   fast-timeout (1.2s) app-shell Service Worker (chat-book-shell-v3, IAP & captive-portal safe)
  src/data/      pure React-free Data & Auto-Reconnect Layer (store, dwell, fallbackCatalog, storage, scheduler, persona)
  src/pages/     Presentation Layer (Pick.tsx + TopicCard.tsx — full-screen vertical paper sheet, zero fetch/api calls)
```

A **module** declares its pages, JSON routes, CLI commands, and what it
contributes to the picker's pool. Nothing else in the repo knows it exists — the
server and the CLI both build their tables by walking the enabled ones, so adding
a feature is one directory and removing one is `MODULES_DISABLED=`.

There are four, and only one of them has a page: `pick` serves `/` plus
`/api/pick` and `/api/catalog`, `notebook` is the content it draws from, `marks`
records implicit engagement & shown history via `/api/marks` and
`/api/feedback/sync`, and `listen` turns rolling ambient room audio into fresh
English next-topic sheets when `GEMINI_API_KEY` is set.

**Runtime dependencies: one.** `minimist`, for the CLI. React is compiled into
`web/dist` at build time and never ships; S3 is `fetch` plus `node:crypto`.

## Tests

```bash
pnpm test        # node:test — signer, draw, marks/sync, dwell & audio steering, data layer, poor-net/reconnect, CJK migration, ambient, listen, CLI
pnpm test:e2e    # Playwright, against the real server over a fixture store (incl. vertical paper-shift-up, SW v3 fast-timeout & lie-fi reconnect)
pnpm typecheck   # server, including the tests
pnpm check       # client
```

The e2e suite's **default project is a phone**, not a desktop — this app is used
one-handed at arm's length, so that is the case that has to work and the laptop
is the afterthought. `phone.spec.ts` asserts `0px` scroll overflow in both
directions, edge-to-edge `100vw × 100dvh` full-screen writing paper
(`border-radius: 0px`, `box-shadow: none`), zero `<button>` elements, zero `<a>`
links, zero `.swipe-stamp` or like/unlike icons, and zero tags, hints, or small
text. `offline.spec.ts` verifies silent offline and hung-navigation reloads via
`/sw.js` (`chat-book-shell-v3`), `0ms` bundled starter fallback, captive-portal
and lie-fi auto-reconnect, tactile vertical next-sheet drag reveal, offline
implicit dwell scheduling and background style persona persistence, automatic CJK
`ai:*` migration, and automatic reconnect sync.
