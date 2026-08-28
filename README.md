# Chat Book

A pocket notebook of things to talk about with the people you know — for the
moment a conversation goes quiet and neither of you can think of anything.

Open it and it has already dealt you a card: not a subject like "travel", but a
sentence you can read out, with two follow-ups underneath for when the first
answer runs dry. Swipe up for the next one, down for the one before.

```
🛟 RESCUE                            USED IT   ☆

What's one thing that happened this week
that you're still thinking about?

→ Good thinking-about or bad thinking-about?
→ Have you told anyone else yet?


   swipe up for the next one · down to go back

            ( Fun )    ( Real )
```

A card and two buttons, and that is the whole screen. No tabs, no Back and Next,
no menu — you swipe, the way you already swipe everything else. Fun draws the
light ones and Real draws the rest, so between them they are still the whole
notebook. Everything else — who you're with, which pack — was a decision to make
before the app had done anything, by someone mid-sentence holding the phone in
one hand, and it is not on this page. The notebook, the people and the stars are
one link away at the foot of it.

On a laptop the arrow keys do what the swipe does.

## What's in it

**Packs** are the shared shelf — themed sets that work with anyone: Rescue,
Warm-ups, Right now, Memory lane, Hypotheticals, Deep cuts, Opinions, Work.
Eight of them, seventy-odd topics, seeded by `pnpm seed`.

**Friends** are the other half, and the reason this is a notebook rather than a
deck of cards. Each person gets their own list — *how's the new place settling
in?*, *how's your sister doing after last year?* — plus the packs that suit
them, plus an `avoid` list of what to stay off. Open someone's page to read
theirs, with the avoid list above their topics; `pnpm pick --friend sam` deals
one scoped to them. The picker on the phone does not scope to a person — it has
one dimension and no menus, which is the trade this version makes.

**Marks** are what you've starred and what you've already asked. Starred topics
come up three times as often; used ones go to sleep for six weeks, so you don't
ask the same person the same question twice and look like you weren't listening.

## Running it

```bash
pnpm install
pnpm seed        # writes a starter notebook into data/
pnpm dev:api     # the JSON API on :4321
pnpm dev         # the pages on :5173, proxying /api to the above
```

Then open <http://localhost:5173>. No credentials, no bucket, no account, not
even a `.env` — with no bucket configured the notebook is just `data/` on disk.

There's a CLI too, which is the fastest way to see it working:

```bash
pnpm pick                      # deal one
pnpm pick -- --friend sam      # deal one for Sam
pnpm pick -- --tone fun        # the light ones, as the phone's Fun button does
pnpm pick -- --depth deep      # only the heavy ones — the finer grade, laptop-only
pnpm packs                     # what's on the shelf
pnpm friends                   # who's in it, and when you last asked them anything
```

## Writing the notebook

The content is JSON files under `data/`, edited on a laptop and uploaded ahead
of time. There is deliberately no editor in the app: composing a good opener is
slow and considered, and the app's job is the exact opposite — hand you one
instantly. Those are different tools.

`data/packs/<id>.json`:

```json
{
  "title": "Rescue",
  "blurb": "The room just went quiet. Say one of these.",
  "emoji": "🛟",
  "topics": [
    {
      "id": "week-thing",
      "depth": "light",
      "opener": "What's one thing that happened this week that you're still thinking about?",
      "followups": ["Good thinking-about or bad thinking-about?", "Have you told anyone else yet?"]
    }
  ]
}
```

`data/friends/<id>.json`:

```json
{
  "name": "Sam",
  "emoji": "🎧",
  "note": "Flatmate 2019–22, now two hours away.",
  "packs": ["memory-lane", "deep-cuts", "rescue"],
  "avoid": ["The old flat's deposit — still unresolved"],
  "topics": [
    {
      "id": "the-move",
      "depth": "medium",
      "opener": "How's the new place settling in — is it starting to feel like yours?",
      "followups": ["What's still in boxes?", "Do you regret the area?"]
    }
  ]
}
```

Notes on the shape:

- **`opener` is the sentence you say.** Not a heading. If the card still needs
  translating into words while someone is looking at you, it has failed.
- **`id` comes from the filename**, not the body — the file's location is what
  every link and every star is keyed on.
- **`depth`** is `light` / `medium` / `deep`. Unstated means `medium`. The phone
  offers two buttons over the three: Fun draws `light`, Real draws `medium` and
  `deep`, so nothing falls between them. `--depth` still takes the exact grade.
- **An empty `packs` list means "no preference"** and draws from the whole
  shelf, not "endorses nothing".
- `pnpm seed` writes the two sample people, `sam` and `alex`. Replace them.

`data/` is gitignored — it has your friends' names in it.

## Deploying

Cloud Run, from source, behind Identity-Aware Proxy. Name the target once:

```bash
cp scripts/deploy.env.example scripts/deploy.env   # PROJECT and BUCKET
```

Then the bucket, and the code:

```bash
pnpm deploy                  # local checks, then Cloud Run from source
pnpm deploy -- --content     # push data/packs + data/friends first, then deploy
pnpm deploy -- --content-only  # just the content
```

`--content` goes through `pnpm push`, not `gcloud storage cp`, so every file is
parsed before it is uploaded — a stray trailing comma reaching the bucket shows
up as a pack missing from the shelf, discovered from a phone, in a pub.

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
un-star whatever you starred on your phone this week.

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
stars you have been tapping and the other does not, so choosing silently would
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

### Access

Set `IAP_ENABLED=true` (behind Identity-Aware Proxy) or `APP_PASSWORD`. On Cloud
Run the server **refuses to start** with neither, and that guard is not
paranoia: the notebook is a list of the people you know, private notes about
them, and the subjects that would hurt them.

## How it's put together

Same shape as its sibling `money-diary`, and for the same reasons.

```
src/
  core/          storage (local + GCS + S3), auth, http, cache, marks, module contract
  modules/       pick · notebook · friends · marks
  server/        node:http host — authenticate, find the route, call it
  cli/           argv -> the same module commands
client/          one .html + one main.*.tsx per page, Vite -> web/dist
```

A **module** declares its pages, JSON routes, CLI commands, nav entry, and what
it contributes to the picker's pool. Nothing else in the repo knows it exists —
the server and the CLI both build their tables by walking the enabled ones, so
adding a feature is one directory and removing one is `MODULES_DISABLED=`.

The one interesting piece of that is how the picker scopes to a person without
any module importing another. Only the friends module knows which packs suit
Sam; only the notebook module knows what is in them. So the friends module
answers with Sam's own topics plus the pack *ids* it endorses, the notebook
module answers with every pack card it has, and the picker intersects the two.
Switch the friends module off and nobody supplies a scope, so the picker draws
from everything — the correct behaviour, arrived at by construction rather than
by a special case.

**Runtime dependencies: one.** `minimist`, for the CLI. React is compiled into
`web/dist` at build time and never ships; S3 is `fetch` plus `node:crypto`.

## Tests

```bash
pnpm test        # node:test — the signer, the draw, validation, the CLI
pnpm test:e2e    # Playwright, against the real server over a fixture store
pnpm typecheck   # server, including the tests
pnpm check       # client
```

The e2e suite's **default project is a phone**, not a desktop — this app is used
one-handed at arm's length, so that is the case that has to work and the laptop
is the afterthought. `phone.spec.ts` asserts the two things nothing else catches:
that no page can be dragged sideways off its own edge, that the picker fits the
screen without scrolling — it gives every vertical drag to the swipe, so anything
you would have to scroll to is unreachable — and that what you tap stays in the
thumb's arc.

It cannot test the swipe itself: Playwright has no gesture for it, and with the
buttons gone the specs drive the deck with the arrow keys instead. That one part
is checked in a browser.
