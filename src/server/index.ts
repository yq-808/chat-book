/**
 * The host.
 *
 * Uses only node:http. The pages are a small React app compiled by Vite into
 * web/dist/ (a build-time step — nothing framework-related ships at runtime);
 * this server hands out those static files plus the JSON API.
 *
 * What it does NOT contain is any knowledge of what the app holds. Every page
 * and every route belongs to a module (`src/modules/`), and this file's whole
 * job is: authenticate, find the route, call it. Adding a feature does not touch
 * this file.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dropAllCaches } from "../core/cache.js";
import {
  assertServerSecure,
  appCredentials,
  checkBasicAuth,
  checkIapForwarded,
  iapEnabled,
} from "../core/auth.js";
import { sendForbidden, sendJson, sendPage, sendUnauthorized, serveStatic } from "../core/http.js";
import { enabledModules } from "../core/modules.js";
import type { ModuleDef, RouteDef, ServerOptions } from "../core/modules.js";
import { ALL_MODULES } from "../modules/index.js";
import { storeLabel } from "../core/storage/index.js";
import type { ModulesPayload } from "../types.js";

export type { ServerOptions };

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The Vite build output: one entry HTML file per page plus a hashed assets/ folder. */
const DIST_DIR = join(PROJECT_ROOT, "web", "dist");

/** A resolved route table: exact path + method -> handler. */
interface Table {
  modules: ModuleDef[];
  pages: Map<string, string>;
  routes: Map<string, RouteDef>;
}

const routeKey = (method: string, path: string): string => `${method} ${path}`;

/**
 * Flattens the enabled modules into two lookup maps.
 *
 * Built once at boot rather than per request, and it throws on a collision: two
 * modules claiming `/api/pick` would otherwise resolve by registration order,
 * which is a coin-flip nobody would think to test.
 */
function buildTable(modules: ModuleDef[]): Table {
  const pages = new Map<string, string>();
  const routes = new Map<string, RouteDef>();

  for (const module of modules) {
    for (const page of module.pages ?? []) {
      for (const path of page.paths) {
        const clash = pages.get(path);
        if (clash) throw new Error(`Two modules serve the page ${path}: ${clash} and ${page.file}`);
        pages.set(path, page.file);
      }
    }
    for (const route of module.routes ?? []) {
      for (const path of route.paths) {
        const key = routeKey(route.method, path);
        if (routes.has(key)) throw new Error(`Two modules serve ${key}`);
        routes.set(key, route);
      }
    }
  }

  return { modules, pages, routes };
}

/**
 * Where to send someone who asks for `/` when no module serves it.
 *
 * `/` belongs to the picker, so with that module switched off the root has no
 * owner — and 404ing the address on the home screen is a poor way to say "this
 * deployment is the notebook without the dice".
 *
 * Only ever called AFTER the page table has missed, which is what guarantees the
 * result is not `/` itself.
 */
function landing(table: Table): string | null {
  for (const module of table.modules) {
    const first = module.pages?.[0]?.paths.find((p) => p !== "/");
    if (first) return first;
  }
  return null;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
  table: Table
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (iapEnabled()) {
    // IAP authenticated the caller at the edge (Google sign-in) and, since the
    // service is locked to IAP-only ingress, every request it forwards carries
    // the assertion header. Reject anything lacking it.
    if (!checkIapForwarded(req.headers)) {
      sendForbidden(res);
      return;
    }
  } else if (!checkBasicAuth(req.headers.authorization)) {
    // No IAP: the app is its own gate. Locally, with no password set,
    // checkBasicAuth returns true and this is a no-op.
    sendUnauthorized(res);
    return;
  }

  // `?fresh=1` on ANY url drops every cached read. The packs are uploaded out of
  // band — that is the whole content pipeline for now — so without this a pack
  // pushed to the bucket is invisible for up to ten minutes with no way to say
  // "look again" short of a redeploy.
  if (url.searchParams.has("fresh")) dropAllCaches();

  const route = table.routes.get(routeKey(method, path));
  if (route) {
    await route.handle({ req, res, url, options, modules: table.modules });
    return;
  }

  if (method === "GET") {
    const page = table.pages.get(path);
    if (page) {
      await sendPage(res, DIST_DIR, page);
      return;
    }

    // The enabled modules, for the client's nav. Served by the host rather than
    // by a module because it describes the SET — no module can answer for its
    // siblings, and one that could would be a module that cannot be removed.
    if (path === "/api/modules") {
      const payload: ModulesPayload = {
        modules: table.modules.map((m) => ({ id: m.id, title: m.title })),
        nav: table.modules.flatMap((m) => m.nav ?? []),
      };
      sendJson(res, 200, payload);
      return;
    }

    if (path === "/") {
      const to = landing(table);
      if (to) {
        res.writeHead(302, { location: to });
        res.end();
        return;
      }
    }

    // Anything else that isn't an API route: try the Vite build output (hashed
    // JS/CSS under /assets, the icons, the manifest) before giving up.
    if (await serveStatic(path, res, DIST_DIR)) return;
  }

  sendJson(res, 404, { error: "Not found" });
}

/**
 * Boots the app and returns the listening server.
 *
 * The handle is returned so a caller can shut it down — `port: 0` plus
 * `server.address()` is how a test binds an ephemeral port and closes it again.
 */
export async function startServer(options: ServerOptions): Promise<Server> {
  // Fail closed: never boot an unauthenticated notebook on Cloud Run.
  assertServerSecure();

  const modules = enabledModules(ALL_MODULES);
  const table = buildTable(modules);

  const server = createServer((req, res) => {
    handle(req, res, options, table).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[server] ${message}`);
      if (!res.headersSent) sendJson(res, 500, { error: message });
      else res.end();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port, resolve);
  });

  console.error(`Chat Book -> http://localhost:${options.port}`);
  console.error(`Store: ${storeLabel()}`);
  console.error(`Modules: ${modules.map((m) => m.id).join(", ")}`);
  console.error(
    iapEnabled()
      ? "Auth: Identity-Aware Proxy (Google sign-in at the edge)"
      : appCredentials()
        ? "Auth: password (HTTP Basic)"
        : "Auth: OFF (set APP_PASSWORD or IAP_ENABLED to enable)"
  );

  return server;
}
