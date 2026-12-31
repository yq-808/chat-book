// Chat Book v2 Service Worker — App-Shell Offline Cache (IAP-safe)
//
// Rules:
// 1. `/api/*` and `/sw.js` always pass straight through to network (never cached).
// 2. Navigation requests (`mode === "navigate"`): network-first, caching ONLY
//    `res.status === 200 && res.type === "basic" && !res.redirected` HTML
//    responses (never 302 IAP redirects, redirected responses rejected by
//    iOS Safari/WebKit, 401, 403, or 5xx), falling back to cached `/` offline.
// 3. Static app-shell assets (`/assets/*`, icons, manifest, fonts): cache-first,
//    populating cache on unredirected `200 basic` misses, plus best-effort
//    precache of `/` and its hashed `/assets/*` bundles during `install`.

const CACHE_NAME = "chat-book-shell-v2";
const ASSET_ATTR_RE = /(?:src|href)=["'](\/assets\/[^"'?#]+)["']/g;
const STATIC_EXT_RE = /\.(?:js|css|svg|ico|png|webmanifest|woff2?)$/i;

function isCacheableHtml(res) {
  return (
    res.status === 200 &&
    res.type === "basic" &&
    !res.redirected &&
    (res.headers.get("content-type") || "").includes("text/html")
  );
}

function isCacheableAsset(res) {
  return res.status === 200 && res.type === "basic" && !res.redirected;
}

function isStaticShellAsset(pathname) {
  return pathname.startsWith("/assets/") || STATIC_EXT_RE.test(pathname);
}

async function precacheAppShell() {
  const cache = await caches.open(CACHE_NAME);
  const res = await fetch("/", { credentials: "same-origin" });
  if (!isCacheableHtml(res)) {
    return;
  }

  await cache.put("/", res.clone());
  const html = await res.text();
  const assetUrls = new Set();
  ASSET_ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ASSET_ATTR_RE.exec(html)) !== null) {
    if (match[1]) assetUrls.add(match[1]);
  }

  await Promise.all(
    Array.from(assetUrls).map(async (assetPath) => {
      try {
        const assetRes = await fetch(assetPath, { credentials: "same-origin" });
        if (isCacheableAsset(assetRes)) {
          await cache.put(assetPath, assetRes);
        }
      } catch {
        // Best-effort precache; runtime cache-first handles future hits.
      }
    })
  );
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(precacheAppShell().catch(() => undefined));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (isCacheableHtml(res)) {
            const copy = res.clone();
            caches
              .open(CACHE_NAME)
              .then((cache) => cache.put("/", copy))
              .catch(() => undefined);
          }
          return res;
        })
        .catch(() =>
          caches.open(CACHE_NAME).then(async (cache) => {
            const cachedShell = (await cache.match("/")) || (await cache.match(req));
            if (cachedShell && !cachedShell.redirected) return cachedShell;
            return new Response("Offline", { status: 503 });
          })
        )
    );
    return;
  }

  if (!isStaticShellAsset(url.pathname)) {
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const hit = await cache.match(req);
      if (hit && !hit.redirected) return hit;
      const res = await fetch(req);
      if (isCacheableAsset(res)) {
        cache.put(req, res.clone()).catch(() => undefined);
      }
      return res;
    })
  );
});
