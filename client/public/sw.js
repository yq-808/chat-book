// Chat Book v3 Service Worker — Fast-Timeout App-Shell Cache (IAP & Captive-Portal Safe)
//
// Rules:
// 1. `/api/*`, `/sw.js`, `/__gcp_iap/*`, and `?gcp-iap-mode=*` always pass
//    straight through to network (never cached or intercepted).
// 2. Navigation requests (`mode === "navigate"`):
//    - Caches ONLY `res.status === 200 && res.type === "basic" && !res.redirected`
//      HTML responses that carry the real Chat Book app-shell DOM sentinel
//      (`id="app"` + `Chat Book`) and lack `Cache-Control: no-store/private` —
//      never `302` IAP redirects, redirected responses rejected by iOS Safari,
//      captive-portal login pages (`200 text/html`), `401`, `403`, or `5xx`.
//    - Calls `fetch(req)` directly with NO `RequestInit` override (preserving
//      WHATWG Fetch `mode === "navigate"` and `redirect === "manual"` so
//      Chromium/WebKit never throw `TypeError` and IAP `302` redirects pass
//      through faithfully).
//    - When a valid cached `/` shell exists, races network fetch against a fast
//      `1200ms` timeout so 2G / lie-fi / dead-socket launches open almost
//      immediately from cache while `event.waitUntil(...)` gives background
//      revalidation up to `6000ms` to refresh `/` silently.
//    - When no cached `/` shell exists yet (first visit), falls back to full
//      network fetch (or `503 Offline` if unreachable).
// 3. Static app-shell assets (`/assets/*`, icons, manifest, fonts): cache-first,
//    populating cache on unredirected `200 basic` misses, plus best-effort
//    precache of `/` and its hashed `/assets/*` bundles during `install`.

const CACHE_NAME = "chat-book-shell-v3";
const NAV_TIMEOUT_MS = 1_200;
const REVALIDATE_TIMEOUT_MS = 6_000;
const ASSET_ATTR_RE = /(?:src|href)=["'](\/assets\/[^"'?#]+)["']/g;
const STATIC_EXT_RE = /\.(?:js|css|svg|ico|png|webmanifest|woff2?)$/i;
const NO_STORE_RE = /\b(?:no-store|private)\b/i;

function isCacheableHtmlHeaders(res) {
  if (
    !res ||
    res.status !== 200 ||
    res.type !== "basic" ||
    res.redirected
  ) {
    return false;
  }
  const cc = res.headers.get("cache-control") || "";
  if (NO_STORE_RE.test(cc)) return false;
  if ((res.headers.get("vary") || "").trim() === "*") return false;
  return (res.headers.get("content-type") || "")
    .toLowerCase()
    .includes("text/html");
}

function isAuthenticAppShellHtml(html) {
  return (
    typeof html === "string" &&
    html.includes('id="app"') &&
    html.includes("Chat Book")
  );
}

function hasExpectedAssetContentType(res, pathname) {
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct || ct.includes("text/html")) return false;
  const p = String(pathname || "").toLowerCase();
  if (p.endsWith(".js") || p.endsWith(".mjs")) {
    return ct.includes("javascript") || ct.includes("ecmascript");
  }
  if (p.endsWith(".css")) return ct.includes("text/css");
  if (p.endsWith(".svg")) return ct.includes("image/svg+xml");
  if (p.endsWith(".png")) return ct.includes("image/png");
  if (p.endsWith(".ico")) return ct.includes("icon") || ct.includes("image/");
  if (p.endsWith(".webmanifest")) {
    return ct.includes("manifest+json") || ct.includes("application/json");
  }
  if (p.endsWith(".woff2") || p.endsWith(".woff")) {
    return (
      ct.includes("font/") ||
      ct.includes("application/font") ||
      ct.includes("application/octet-stream")
    );
  }
  return false;
}

function isCacheableAsset(res, pathname) {
  if (!res || res.status !== 200 || res.type !== "basic" || res.redirected) {
    return false;
  }
  const cc = res.headers.get("cache-control") || "";
  if (NO_STORE_RE.test(cc)) return false;
  if ((res.headers.get("vary") || "").trim() === "*") return false;
  return hasExpectedAssetContentType(res, pathname);
}

function isStaticShellAsset(pathname) {
  return pathname.startsWith("/assets/") || STATIC_EXT_RE.test(pathname);
}

function extractAssetPaths(html) {
  const assetUrls = new Set();
  const re = new RegExp(ASSET_ATTR_RE.source, "g");
  let match;
  while ((match = re.exec(html)) !== null) {
    if (match[1]) assetUrls.add(match[1]);
  }
  return Array.from(assetUrls);
}

async function fetchUrlWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function verifyAndCacheHtmlShell(cache, res) {
  if (!isCacheableHtmlHeaders(res)) return false;
  try {
    const inspectCopy = res.clone();
    const putCopy = res.clone();
    const html = await inspectCopy.text();
    if (!isAuthenticAppShellHtml(html)) {
      return false;
    }

    const assetPaths = extractAssetPaths(html);
    for (const assetPath of assetPaths) {
      const existing = await cache.match(assetPath);
      if (existing && !existing.redirected) continue;
      const assetRes = await fetchUrlWithTimeout(
        assetPath,
        { credentials: "same-origin" },
        REVALIDATE_TIMEOUT_MS
      );
      if (!isCacheableAsset(assetRes, assetPath)) {
        return false;
      }
      await cache.put(assetPath, assetRes);
    }

    await cache.put("/", putCopy);
    return true;
  } catch {
    return false;
  }
}

async function precacheAppShell() {
  const cache = await caches.open(CACHE_NAME);
  const res = await fetchUrlWithTimeout(
    "/",
    { credentials: "same-origin" },
    REVALIDATE_TIMEOUT_MS
  );
  await verifyAndCacheHtmlShell(cache, res);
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
  if (
    url.pathname.startsWith("/api/") ||
    url.pathname === "/sw.js" ||
    url.pathname.startsWith("/__gcp_iap/") ||
    url.searchParams.has("gcp-iap-mode")
  ) {
    return;
  }

  if (req.mode === "navigate") {
    let resolveBackground;
    const backgroundDone = new Promise((resolve) => {
      resolveBackground = resolve;
    });
    let bgTimer;
    event.waitUntil(
      Promise.race([
        backgroundDone,
        new Promise((resolve) => {
          bgTimer = setTimeout(resolve, REVALIDATE_TIMEOUT_MS);
        }),
      ]).finally(() => {
        clearTimeout(bgTimer);
      })
    );

    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cachedShell =
          (await cache.match("/")) || (await cache.match(req));
        const hasValidCache = Boolean(cachedShell && !cachedShell.redirected);

        if (!hasValidCache) {
          try {
            const res = await fetch(req);
            await verifyAndCacheHtmlShell(cache, res);
            return res;
          } catch {
            return new Response("Offline", { status: 503 });
          } finally {
            resolveBackground();
          }
        }

        // Call `fetch(req)` with NO RequestInit override: WHATWG Fetch forbids
        // non-empty RequestInit when passing a Request with `mode === "navigate"`,
        // and preserving `redirect === "manual"` passes IAP 302s straight through.
        const networkPromise = fetch(req)
          .then(async (res) => {
            const verifiedHtml = await verifyAndCacheHtmlShell(cache, res);
            return { res, verifiedHtml };
          })
          .catch(() => null)
          .finally(() => {
            resolveBackground();
          });

        let navTimer;
        const timeoutPromise = new Promise((resolve) => {
          navTimer = setTimeout(() => resolve(null), NAV_TIMEOUT_MS);
        });

        try {
          const outcome = await Promise.race([networkPromise, timeoutPromise]);
          if (outcome && outcome.res) {
            const { res, verifiedHtml } = outcome;
            // Pass through real IAP auth redirects/challenges when fast & online.
            if (
              res.type === "opaqueredirect" ||
              (res.status >= 300 && res.status < 400) ||
              res.status === 401 ||
              res.status === 403
            ) {
              return res;
            }
            // Only return 200 HTML if it verified as our authentic app shell
            // (never serve a spoofed 200 text/html café captive-portal page over a valid cached shell!).
            if (res.status === 200 && verifiedHtml && !res.redirected) {
              return res;
            }
          }
          return cachedShell;
        } finally {
          clearTimeout(navTimer);
        }
      })()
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
      if (isCacheableAsset(res, url.pathname)) {
        cache.put(req, res.clone()).catch(() => undefined);
      }
      return res;
    })
  );
});
