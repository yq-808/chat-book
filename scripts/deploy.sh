#!/usr/bin/env bash
#
# Deploy Chat Book to Cloud Run.
#
# Redeploys the `chat-book` service from source (Cloud Build builds the
# Dockerfile). IAP, the runtime service account, the container env
# (`GCS_BUCKET`, `IAP_ENABLED=true`) are all *persistent* service settings, so a
# plain redeploy preserves them — this script deliberately passes neither
# `--allow-unauthenticated` nor `--iap`, since either would reopen or reset the
# IAP-only gate.
#
# The image never contains the notebook: `.dockerignore` excludes `data/`, and
# the running container reads it from the bucket instead. So code and content
# ship on separate paths — use `--content` to also push the local packs to the
# bucket.
#
# `--content` goes through `pnpm push`, not `gcloud storage cp`, so every file is
# PARSED before it is uploaded. It borrows a token from the active gcloud
# account because a laptop has no metadata server to ask.
#
# The star history goes to Firestore rather than the bucket, and is switched on
# by `FIRESTORE_PROJECT` below. The database itself is created ONCE by hand (see
# the README) — creating one is not idempotent and has no business running on
# every deploy.
#
# There is deliberately no way to push `marks/`. Stars and used-dates are
# written by the deployed app as you tap, so a laptop's copy is always the older
# one, and pushing it would silently un-star whatever you starred on your phone
# this week. `src/cli/push.ts` skips the prefix for the same reason.
#
# Usage:
#   scripts/deploy.sh                # local checks, then redeploy the service
#   scripts/deploy.sh --content      # also push data/packs to the bucket
#   scripts/deploy.sh --content-only # only push the content; no redeploy
#   scripts/deploy.sh --skip-checks  # skip typecheck/test/build (faster, riskier)
#
# Where it deploys comes from `scripts/deploy.env` (gitignored — see
# deploy.env.example) or from the environment: `PROJECT=other scripts/deploy.sh`.
set -euo pipefail

cd "$(dirname "$0")/.."

# Environment wins over the file, so a one-off override on the command line is
# not silently overwritten by the checked-out config.
if [ -f scripts/deploy.env ]; then
  while IFS='=' read -r key value; do
    case "$key" in
      PROJECT|REGION|SERVICE|BUCKET) [ -n "${!key:-}" ] || printf -v "$key" '%s' "$value" ;;
    esac
  done < <(grep -E '^[A-Z_]+=' scripts/deploy.env || true)
fi

REGION="${REGION:-asia-east1}"
SERVICE="${SERVICE:-chat-book}"

for required in PROJECT BUCKET; do
  [ -n "${!required:-}" ] || {
    echo "$required is not set — copy scripts/deploy.env.example to scripts/deploy.env and fill it in." >&2
    exit 1
  }
done

push_content=false
skip_checks=false
deploy=true
for arg in "$@"; do
  case "$arg" in
    --content)      push_content=true ;;
    --content-only) push_content=true; deploy=false; skip_checks=true ;;
    --skip-checks)  skip_checks=true ;;
    -h|--help)      sed -n '2,/^set -euo/p' "$0" | sed 's/^# \{0,1\}//; /^set -euo/d'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 1 ;;
  esac
done

command -v gcloud >/dev/null || { echo "gcloud not found — install the Google Cloud SDK." >&2; exit 1; }

account=$(gcloud auth list --filter=status:ACTIVE --format='value(account)' 2>/dev/null || true)
[ -n "$account" ] || { echo "No active gcloud account — run 'gcloud auth login'." >&2; exit 1; }
echo "==> Project $PROJECT · region $REGION · as $account"

if [ "$push_content" = true ]; then
  # Runs through the CLI rather than `gcloud storage cp`, so every file is PARSED
  # before it is uploaded. A stray trailing comma otherwise reaches the bucket
  # and shows up as a pack missing from the shelf — discovered from a phone, in
  # a pub, at the worst possible moment.
  echo "==> Pushing data/ to gs://$BUCKET"
  GCS_BUCKET="$BUCKET" \
  GOOGLE_OAUTH_TOKEN="$(gcloud auth print-access-token --project "$PROJECT")" \
    node --import tsx/esm src/index.ts push
fi

if [ "$deploy" = true ]; then
  # Catch a broken build locally (the same tsc Cloud Build runs) before paying
  # for a multi-minute remote build, and keep a red suite from shipping.
  if [ "$skip_checks" = false ]; then
    echo "==> Local checks: typecheck · test · build"
    pnpm typecheck
    pnpm test
    pnpm build
  fi

  echo "==> Deploying $SERVICE from source (this runs Cloud Build; a few minutes)"
  # `--update-env-vars` MERGES; `--set-env-vars` would replace the whole set and
  # wipe GCS_BUCKET and IAP_ENABLED, which is the reset this script exists to
  # avoid. Idempotent, so it is safe on every deploy.
  gcloud run deploy "$SERVICE" \
    --source . \
    --project "$PROJECT" \
    --region "$REGION" \
    --update-env-vars "FIRESTORE_PROJECT=$PROJECT" \
    --no-allow-unauthenticated

  url=$(gcloud run services describe "$SERVICE" --project "$PROJECT" --region "$REGION" \
        --format='value(status.url)' 2>/dev/null || true)
  echo "==> Done. ${url:+Service (behind IAP): $url}"
fi
