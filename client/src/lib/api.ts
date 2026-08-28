// Typed wrappers over the app's JSON API. One place that knows the routes and
// the error convention, instead of a bare fetch in every page.

import type {
  ShelfView,
  PackView,
  PeopleView,
  FriendView,
  PickView,
  SavedView,
  ModulesPayload,
  Depth,
  Tone,
} from "./types";

/**
 * The message a failed request should carry.
 *
 * Every error route here answers `{ error: "..." }`, and several are written FOR
 * the reader — `No one called "sam"` says more than `404 Not Found` about a link
 * that no longer resolves. Falls back to the status when the body is not JSON.
 */
async function failure(res: Response): Promise<Error> {
  const fallback = `${res.status} ${res.statusText}`;
  try {
    const body = (await res.json()) as { error?: unknown };
    return new Error(typeof body.error === "string" && body.error ? body.error : fallback);
  } catch {
    return new Error(fallback);
  }
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw await failure(res);
  return (await res.json()) as T;
}

async function postJson<T>(path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await failure(res);
  return (await res.json()) as T;
}

export interface PickQuery {
  friend?: string;
  pack?: string;
  depth?: Depth;
  /** The one dimension the picker page offers. */
  tone?: Tone;
  /** Refs already seen this sitting, so "Next" moves on. */
  exclude?: string[];
}

/** Deal one topic. */
export function getPick(query: PickQuery = {}): Promise<PickView> {
  const params = new URLSearchParams();
  if (query.friend) params.set("friend", query.friend);
  if (query.pack) params.set("pack", query.pack);
  if (query.depth) params.set("depth", query.depth);
  if (query.tone) params.set("tone", query.tone);
  if (query.exclude?.length) params.set("exclude", query.exclude.join(","));
  const qs = params.toString();
  return getJson(`/api/pick${qs ? `?${qs}` : ""}`);
}

/** The shelf of shared packs. */
export const getPacks = (): Promise<ShelfView> => getJson("/api/packs");

/** One pack, opened. */
export const getPack = (id: string): Promise<PackView> =>
  getJson(`/api/pack?id=${encodeURIComponent(id)}`);

/** Everyone in the notebook. */
export const getFriends = (): Promise<PeopleView> => getJson("/api/friends");

/** One person, opened. */
export const getFriend = (id: string): Promise<FriendView> =>
  getJson(`/api/friend?id=${encodeURIComponent(id)}`);

/** Starred topics and the recently-used log. */
export const getMarks = (): Promise<SavedView> => getJson("/api/marks");

/**
 * Star a topic, mark it used, or both.
 *
 * Returns the whole refreshed saved view rather than an acknowledgement, so the
 * one page that lists marks re-renders from what was stored rather than from
 * what it hoped. Pages that only need the tap to land ignore the result.
 */
export const setMark = (
  ref: string,
  change: { starred?: boolean; used?: boolean }
): Promise<SavedView> => postJson("/api/marks", { ref, ...change });

/**
 * Which modules this deployment runs, and the nav they contribute.
 *
 * Fetched rather than compiled in: the build is one artefact for every
 * configuration (the toggle is runtime), so the client cannot know at build time
 * which pages exist. Linking to one that does not is the most visible way to get
 * a disabled module wrong.
 */
export const getModules = (): Promise<ModulesPayload> => getJson("/api/modules");
