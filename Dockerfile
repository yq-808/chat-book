# Multi-stage build for Cloud Run.
#
# Stage 1 compiles TypeScript to dist/ with the full toolchain. Stage 2 is a
# slim runtime carrying only the compiled output, the built pages, and
# production deps (just minimist) — tsx/esbuild/React never ship to production.
#
# React is a devDependency on purpose: it is compiled INTO web/dist by Vite at
# build time, so the runtime image has no framework in it at all. Same for the
# bucket clients — `src/core/storage/{gcs,s3}.ts` and node's own `fetch`, no
# cloud SDK on either side.

# --- build -----------------------------------------------------------------
FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable

# Install all deps against the frozen lockfile, then compile.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
# `pnpm build` is `tsc && vite build`: the server compiles to dist/, and the
# React client compiles to web/dist/. Both sources are needed.
COPY tsconfig.json vite.config.ts ./
COPY src ./src
COPY client ./client
RUN pnpm build

# --- runtime ---------------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app
RUN corepack enable
ENV NODE_ENV=production

# Production dependencies only. --ignore-scripts skips the esbuild native build,
# which is a dev-only concern (tsx). minimist is the sole runtime dependency.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

# Compiled server plus the built pages. `server/index.ts` resolves a page as
# <module dir>/../web/dist/<page>.html, so from /app/dist/server/index.js that is
# /app/web/dist/<page>.html — the built client sits at web/dist beside dist/.
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist

# Cloud Run injects PORT (default 8080); cli/index.ts honours it.
EXPOSE 8080
CMD ["node", "dist/index.js", "serve"]
