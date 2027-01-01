# Chat Book

Something to say when the table goes quiet.

Open it and it has already dealt you a card: not a subject like "travel", but a
sentence you can read out to a group, with two follow-ups underneath for when
the first answer runs dry. Swipe **right** to like (`👍`) and deal the next one,
or **left** to pass (`👎`) and deal the next one — the card tilts with your
thumb and flies when you let it go.

```
┌──────────────────────────────────────────┐
│ 🛟 RESCUE                                │
│                                          │
│ Anything from this week that's still     │
│ on your mind?                            │
│                                          │
│ → Is it the good kind or the other kind? │
│ → Does it usually stay this long?        │
└──────────────────────────────────────────┘
         ← pass · swipe · like →

           ( ↩ )   ( 👎 )   ( 👍 )
             ( Fun )   ( Real )
```

One calm card deck and thumb-arc controls at the bottom, and that is the whole
app. One screen: no tabs, no menu, no cramped buttons inside the card, nowhere
else to go — swipe right or left (with a 24px screen-edge guard on `.pick-card`
and `touch-action: pan-y` so iOS Safari's edge Back/Forward swipe stays
untouched), or tap Back (`↩`), Pass (`👎`), and Like (`👍`) right under your
thumb. Fun draws the light ones and Real draws the rest, so between them they
are still the whole notebook.

When `GEMINI_API_KEY` is configured, Chat Book listens continuously in the
background with no Listen or Record button. Silent windows are skipped locally,
quiet rooms leave the screen alone, and fresh ready-to-read-aloud next topics
blend seamlessly into the same swipeable deck while preserving your history —
matching whatever language the table is speaking. Live conversation audio is
treated as a conversational clue rather than a rigid fence, balancing 1–2
context-grounded bridges with 1–2 divergent, serendipitous pivots guided by
your style preferences.

On a laptop you can drag cards with a mouse or use the keyboard (`→` like &
next, `←` pass & next, `↑` or `Backspace` back, `↓` or `Space` neutral next).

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
up, anyone can let it pass, and it is worth more than one answer. The follow-ups
work the same way: they widen (*anyone else find that?*, *does it go the other
way?*) rather than pressing whoever spoke or naming who is up next.

## What's in it

**Packs** are the shelf — themed sets of topics: Rescue, Warm-ups, Right now,
Memory lane, Hypotheticals, Deep cuts, Opinions, Work. Eight of them, seventy-odd
topics, seeded by `pnpm seed`.

**👍 / 👎 feedback & style persona** work across every card (notebook and AI
alike). Swiping left or tapping `👎` flies past a topic and suppresses both
that card and closely phrased variants from resurfacing. Swiping right or
tapping `👍` likes the card idempotently (going Back and swiping right again
keeps it liked), pauses it briefly on a resurfacing cooldown so it does not
repeat right away, and brings it back more often later; stepping Back (`↩`) shows
a quiet read-only `Liked` or `Passed` pill on the card. Once you have recorded
two or more marks, Chat Book infers an understated single-line style profile
(`Style: …` with a one-tap `Reset`) that guides both offline draws (while
preserving a serendipitous exploration floor so fresh themes always stay
discoverable) and online AI suggestions.

**Offline-first Data Layer & app-shell cache.** After your first visit, a
Service Worker (`/sw.js`) caches the app shell and `client/src/data/` persists
the hydrated catalog, recent AI cards, style persona, and queued feedback in
`localStorage`. Reloading in a basement pub or on a plane opens immediately with
a quiet `· Offline` suffix on the pool line — swiping, switching `Fun`/`Real`,
and tapping `👍`/`👎` all run locally and sync idempotently via
`POST /api/feedback/sync` once connectivity returns.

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
pnpm pick -- --tone fun        # the light ones, as the phone's Fun button does
pnpm pick -- --depth deep      # only the heavy ones — the finer grade, laptop-only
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
  "blurb": "The table just went quiet. Say one of these and let it go round.",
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

- **`opener` is the sentence you say**, out loud, to the room and to nobody in
  particular. Not a heading, and not a turn handed round. If the card still
  needs translating into words while five people are looking at you, it has
  failed.
- **`id` comes from the filename**, not the body — the file's location is what
  every mark is keyed on.
- **`depth`** is `light` / `medium` / `deep`. Unstated means `medium`. The phone
  offers two buttons over the three: Fun draws `light`, Real draws `medium` and
  `deep`, so nothing falls between them. `--depth` still takes the exact grade.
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
tap, so a laptop's copy is always the older one — pushing it would silently
un-like whatever you liked on your phone this week.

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
marks you have been tapping and the other does not, so choosing silently would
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

### Like history

Every like or un-like transition on a notebook `pack:*` topic appends one
document to **Firestore** (including when a dislike clears a previous like): who
tapped it (the IAP-signed-in Google account), the topic reference with its pack
and topic split out, whether it is now liked or un-liked, and when. Nothing in
the app reads it back — the picker still weights on `marks/index.json` in the
bucket. It is a record to do something with later.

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
  public/sw.js   app-shell Service Worker (network-first HTML, cache-first assets, /api pass-through)
  src/data/      pure React-free Data & Offline Sync Layer (store, storage, scheduler, persona)
  src/pages/     Presentation Layer (Pick.tsx + TopicCard.tsx — zero direct fetch/api calls)
```

A **module** declares its pages, JSON routes, CLI commands, and what it
contributes to the picker's pool. Nothing else in the repo knows it exists — the
server and the CLI both build their tables by walking the enabled ones, so adding
a feature is one directory and removing one is `MODULES_DISABLED=`.

There are four, and only one of them has a page: `pick` serves `/` plus
`/api/pick` and `/api/catalog`, `notebook` is the content it draws from, `marks`
records feedback via `/api/marks` and `/api/feedback/sync`, and `listen` turns
rolling ambient room audio into fresh next-topic cards when `GEMINI_API_KEY` is
set.

**Runtime dependencies: one.** `minimist`, for the CLI. React is compiled into
`web/dist` at build time and never ships; S3 is `fetch` plus `node:crypto`.

## Tests

```bash
pnpm test        # node:test — signer, draw, marks/sync, data layer, ambient, listen, CLI
pnpm test:e2e    # Playwright, against the real server over a fixture store (incl. offline reload)
pnpm typecheck   # server, including the tests
pnpm check       # client
```

The e2e suite's **default project is a phone**, not a desktop — this app is used
one-handed at arm's length, so that is the case that has to work and the laptop
is the afterthought. `phone.spec.ts` asserts that the page fits the screen
without scrolling in either direction, that what you tap stays in the thumb's
arc, and that there is still nowhere to navigate to. `offline.spec.ts` verifies
real offline reloads via `/sw.js`, offline `👍`/`👎` scheduling and style
persona persistence, zero phone viewport overflow, and automatic reconnect sync.
