/**
 * The one storage abstraction the notebook sits on.
 *
 * Object storage is the lowest common denominator between a local filesystem
 * and a cloud bucket: a flat namespace of keys holding opaque blobs. Everything
 * the notebook needs — read a pack, list the friends, save which topics are
 * starred — reduces to put / get / list over string keys, so that is all this
 * interface exposes.
 *
 * Keys use `/` as a separator (`packs/warmups.json`). Drivers translate that to
 * whatever their backend wants: nested directories on disk, object names in S3.
 */
export interface ObjectStore {
  /** Writes `body` at `key`, overwriting. Must throw on failure — a dropped
   * write silently loses a star the holder just tapped. */
  put(key: string, body: string): Promise<void>;

  /** Reads the object at `key`, or `null` if it does not exist. Other errors
   * throw. */
  get(key: string): Promise<string | null>;

  /** Lists keys beginning with `prefix`. Returns `[]` when none match. */
  list(prefix: string): Promise<string[]>;

  /**
   * Creates `key` holding `body` ONLY if nothing is there, as one atomic
   * operation, and reports whether this call is the one that created it.
   *
   * Optional, because it is the one method a backend might genuinely be unable
   * to offer, and a caller MUST have a path for a store that omits it. Nothing
   * in this app requires it today — it is here so the interface is the same one
   * `money-diary` uses, and a lease can be built on it later without a driver
   * rewrite.
   */
  putIfAbsent?(key: string, body: string): Promise<boolean>;

  /** Deletes `key`. A key that is not there is not an error. */
  remove?(key: string): Promise<void>;
}
