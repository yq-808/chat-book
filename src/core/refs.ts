/**
 * Topic references: `pack:warm-ups/coffee-order`.
 *
 * A mark (starred, last used) has to name a topic without holding a copy of it,
 * and a topic id is only unique WITHIN its pack — two packs may both sensibly
 * call something `first-job`. The reference is therefore the pack id and the
 * topic id, with a `pack:` prefix kept in the string so an older marks file
 * still matches and a future second kind of source has somewhere to go.
 *
 * Parsing is here rather than inline at each call site because the naive split
 * is wrong: ids may contain `/` (nothing forbids it), so the topic id is
 * everything after the FIRST slash, not the last segment. Getting that backwards
 * silently mis-keys a mark, which shows up as a star that will not stick.
 */

export interface ParsedRef {
  /** The pack id. */
  sourceId: string;
  topicId: string;
}

/** Builds the canonical reference string. */
export const refOf = (sourceId: string, topicId: string): string =>
  `pack:${sourceId}/${topicId}`;

/** Parses a reference, or null when it is not one. Never throws — the value can
 *  arrive from a query string or a stored marks file written by an older build. */
export function parseRef(ref: string): ParsedRef | null {
  if (!ref.startsWith("pack:")) return null;

  const rest = ref.slice("pack:".length);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;

  return { sourceId: rest.slice(0, slash), topicId: rest.slice(slash + 1) };
}

/**
 * Whether a string is safe to use as one segment of a storage key.
 *
 * Ids reach the store from query strings (`/api/pick?pack=…`), so an unchecked
 * one is a path traversal into another prefix — `../marks/index` would read the
 * marks file as though it were a pack. Restricting to the shape ids actually
 * take is simpler to be sure of than escaping.
 */
export const isSafeId = (id: string): boolean => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(id);
