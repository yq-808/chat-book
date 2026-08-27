/**
 * Topic references: `pack:warmups/coffee-order`, `friend:sam/the-move`.
 *
 * A mark (starred, last used) has to name a topic without holding a copy of it,
 * and a topic id is only unique WITHIN its pack or its friend — two packs may
 * both sensibly call something `first-job`. The reference is therefore the
 * source kind, the source id, and the topic id.
 *
 * Parsing is here rather than inline at each call site because the naive split
 * is wrong: ids may contain `/` (nothing forbids it), so the topic id is
 * everything after the FIRST slash, not the last segment. Getting that backwards
 * silently mis-keys a mark, which shows up as a star that will not stick.
 */

/** Where a topic came from. */
export type RefKind = "pack" | "friend";

export interface ParsedRef {
  kind: RefKind;
  /** The pack id or the friend id. */
  sourceId: string;
  topicId: string;
}

/** Builds the canonical reference string. */
export const refOf = (kind: RefKind, sourceId: string, topicId: string): string =>
  `${kind}:${sourceId}/${topicId}`;

/** Parses a reference, or null when it is not one. Never throws — the value can
 *  arrive from a query string or a stored marks file written by an older build. */
export function parseRef(ref: string): ParsedRef | null {
  const colon = ref.indexOf(":");
  if (colon === -1) return null;
  const kind = ref.slice(0, colon);
  if (kind !== "pack" && kind !== "friend") return null;

  const rest = ref.slice(colon + 1);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;

  return { kind, sourceId: rest.slice(0, slash), topicId: rest.slice(slash + 1) };
}

/**
 * Whether a string is safe to use as one segment of a storage key.
 *
 * Ids reach the store from query strings (`/api/pack?id=…`), so an unchecked one
 * is a path traversal into another prefix — `../marks/index` would read the
 * marks file as though it were a pack. Restricting to the shape ids actually
 * take is simpler to be sure of than escaping.
 */
export const isSafeId = (id: string): boolean => /^[a-z0-9][a-z0-9-]{0,63}$/i.test(id);
