#!/usr/bin/env bash
#
# Build a slim linux/amd64 runtime image locally, push to Artifact Registry,
# and deploy Chat Book to Cloud Run behind native Identity-Aware Proxy (`--iap`).
#
# Designed for projects without Cloud Build or GCS buckets, and works even
# behind networks where containers cannot reach public npm directly:
#   - Compiles server + client locally (`pnpm build`).
#   - Stages ONLY compiled `dist/`, `web/dist/`, clean seeded starter packs
#     (`scripts/seed.mts` into a throwaway dir — never copying host `data/`),
#     and the single pure-JS runtime dependency (`minimist`) into a slim
#     `node:22-alpine` image.
#   - Deploys to Cloud Run with `--no-allow-unauthenticated --iap` and
#     `IAP_ENABLED=true`.
#
# Configuration comes from environment variables or a gitignored
# `scripts/deploy-iap.env` file:
#
#   IMAGE=us-central1-docker.pkg.dev/<project>/apps/chat-book:latest
#   RUNTIME_SA=<runtime-sa>@<project>.iam.gserviceaccount.com
#   REGION=us-central1              # optional, default us-central1
#   SERVICE=chat-book               # optional, default chat-book
#   GCLOUD_CONFIG=                  # optional named gcloud configuration
#   GEMINI_API_KEY=                 # optional free-tier AI Studio API key
#
# Usage:
#   scripts/deploy-iap.sh                # checks, docker build/push, deploy
#   scripts/deploy-iap.sh --skip-checks  # skip local test/lint checks (still builds)
set -euo pipefail

cd "$(dirname "$0")/.."

if [ -f scripts/deploy-iap.env ]; then
  while IFS='=' read -r key value; do
    case "$key" in
      IMAGE|RUNTIME_SA|REGION|SERVICE|GCLOUD_CONFIG|GEMINI_API_KEY|GEMINI_MODELS)
        [ -n "${!key:-}" ] || printf -v "$key" '%s' "$value"
        ;;
    esac
  done < <(grep -E '^[A-Z_]+=' scripts/deploy-iap.env || true)
fi

REGION="${REGION:-us-central1}"
SERVICE="${SERVICE:-chat-book}"

for required in IMAGE RUNTIME_SA; do
  [ -n "${!required:-}" ] || {
    echo "$required is not set — pass it in the environment or in scripts/deploy-iap.env." >&2
    exit 1
  }
done

skip_checks=false
for arg in "$@"; do
  case "$arg" in
    --skip-checks) skip_checks=true ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed 's/^# \{0,1\}//; /^set -euo/d'; exit 0 ;;
    *) echo "Unknown option: $arg (try --help)" >&2; exit 1 ;;
  esac
done

command -v docker >/dev/null || { echo "docker not found." >&2; exit 1; }
command -v gcloud >/dev/null || { echo "gcloud not found." >&2; exit 1; }

if [ "$skip_checks" = false ]; then
  echo "==> Local checks: typecheck · check · lint · test · build"
  pnpm typecheck
  pnpm check
  pnpm lint
  pnpm test
  pnpm build
else
  echo "==> Building server + client"
  pnpm build
fi

stage="$(mktemp -d "${TMPDIR:-/tmp}/chat-book-image.XXXXXX")"
trap 'rm -rf "$stage"' EXIT

echo "==> Staging slim linux/amd64 image context"
cp package.json "$stage/package.json"
cp -R dist "$stage/dist"
mkdir -p "$stage/web"
cp -R web/dist "$stage/web/dist"
DATA_DIR="$stage/data" node --import tsx/esm scripts/seed.mts >/dev/null

# Copy the sole runtime dependency (pure-JS minimist) with symlinks dereferenced.
mkdir -p "$stage/node_modules"
cp -RL node_modules/minimist "$stage/node_modules/minimist"

cat > "$stage/Dockerfile" << 'DOCKERFILE'
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
COPY node_modules ./node_modules
COPY dist ./dist
COPY web/dist ./web/dist
COPY data ./data
EXPOSE 8080
CMD ["node", "dist/index.js", "serve"]
DOCKERFILE

echo "==> Building linux/amd64 image $IMAGE"
docker build --platform linux/amd64 -t "$IMAGE" "$stage"

echo "==> Pushing image $IMAGE"
if [ -n "${GCLOUD_CONFIG:-}" ]; then
  CLOUDSDK_ACTIVE_CONFIG_NAME="$GCLOUD_CONFIG" docker push "$IMAGE"
else
  docker push "$IMAGE"
fi

gcloud_args=()
if [ -n "${GCLOUD_CONFIG:-}" ]; then
  gcloud_args+=(--configuration="$GCLOUD_CONFIG")
fi

env_vars="IAP_ENABLED=true"
if [ -n "${GEMINI_API_KEY:-}" ]; then
  env_vars="${env_vars},GEMINI_API_KEY=${GEMINI_API_KEY}"
fi
if [ -n "${GEMINI_MODELS:-}" ]; then
  env_vars="${env_vars},GEMINI_MODELS=${GEMINI_MODELS}"
fi

echo "==> Deploying $SERVICE to $REGION behind native --iap"
# Note: `gcloud run deploy --iap` can emit a non-fatal "Setting IAM policy failed"
# warning when project-level IAP IAM is already bound by an admin.
gcloud "${gcloud_args[@]}" run deploy "$SERVICE" \
  --image="$IMAGE" \
  --region="$REGION" \
  --service-account="$RUNTIME_SA" \
  --no-allow-unauthenticated \
  --iap \
  --max-instances=1 \
  --cpu=1 \
  --memory=1Gi \
  --update-env-vars="$env_vars" \
  --quiet

url=$(gcloud "${gcloud_args[@]}" run services describe "$SERVICE" \
      --region="$REGION" --format='value(status.url)' 2>/dev/null || true)
echo "==> Done. ${url:+Service (behind IAP): $url}"
