/**
 * The HTTP primitives every module's routes are written against.
 *
 * Kept out of `server/` so a module can declare a route without importing the
 * server — which is what stops the dependency running the wrong way round
 * (server knows its modules; a module must not know the server).
 */

import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Sends a 413 response with `Connection: close` and safely tears down any
 * unread request stream once the response flushes so keep-alive sockets never
 * parse leftover payload bytes as the next request.
 */
export function sendPayloadTooLarge(
  res: ServerResponse,
  req: IncomingMessage,
  error: string
): void {
  if (typeof res.once === "function") {
    res.once("finish", () => {
      if (!req.complete && typeof req.destroy === "function") {
        req.destroy();
      }
    });
  }
  sendJson(res, 413, { error }, { connection: "close" });
}

/** Sends a 401 that makes a browser show its native login prompt. */
export function sendUnauthorized(res: ServerResponse): void {
  res.writeHead(401, {
    "www-authenticate": 'Basic realm="Chat Book", charset="UTF-8"',
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ error: "Unauthorized" }));
}

/** Sends a 403 for a request that did not arrive through the proxy. */
export function sendForbidden(res: ServerResponse): void {
  res.writeHead(403, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ error: "Forbidden" }));
}

/** Thrown when a request body exceeds `readBody`'s byte ceiling. */
export class BodyTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Request body exceeded ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
  }
}

/** Thrown when `readBody` is asked for strict JSON and receives malformed text. */
export class InvalidJsonError extends Error {
  constructor() {
    super("Request body is not valid JSON");
    this.name = "InvalidJsonError";
  }
}

export interface ReadBodyOptions {
  /** Maximum accepted raw request bytes. Defaults to 1 MiB. */
  maxBytes?: number;
  /** When true, malformed JSON throws `InvalidJsonError` instead of `{}`. */
  strictJson?: boolean;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

export async function readBody(
  req: IncomingMessage,
  options: ReadBodyOptions = {}
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    if (options.strictJson) throw new InvalidJsonError();
    return {};
  }
}

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** Serves one built page out of `distDir` by filename. */
export async function sendPage(
  res: ServerResponse,
  distDir: string,
  file: string
): Promise<void> {
  const html = await readFile(join(distDir, file), "utf8");
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-cache",
  });
  res.end(html);
}

/**
 * Serves a built asset (Vite's hashed JS/CSS, `/sw.js`, etc.), returning false
 * when there is no such file so the caller can fall through to a 404.
 */
export async function serveStatic(
  pathname: string,
  res: ServerResponse,
  distDir: string
): Promise<boolean> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  const resolved = normalize(join(distDir, decoded));
  if (resolved !== distDir && !resolved.startsWith(distDir + sep)) return false;

  const type = CONTENT_TYPES[extname(resolved)];
  if (!type) return false;

  let body: Buffer;
  try {
    body = await readFile(resolved);
  } catch {
    return false;
  }

  // Vite fingerprints filenames under assets/, so those can be cached forever.
  // Root assets such as `/sw.js` use `no-cache` so Service Worker updates activate cleanly.
  const immutable = resolved.startsWith(join(distDir, "assets") + sep);
  const headers: Record<string, string> = {
    "content-type": type,
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    "x-content-type-options": "nosniff",
  };
  if (decoded === "/sw.js" || pathname === "/sw.js") {
    headers["service-worker-allowed"] = "/";
  }
  res.writeHead(200, headers);
  res.end(body);
  return true;
}
