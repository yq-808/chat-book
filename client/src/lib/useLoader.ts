/**
 * The load-once-then-reload machine every page that reads an endpoint needs.
 *
 * Six pages would otherwise each hold their own copy: two `useState`s, the same
 * try/catch/finally, the same "Couldn't load" string, and the same mount effect.
 * They would be identical because the decision is the same everywhere — show
 * something while the request is out, keep the last error on screen, fetch once
 * when the page opens — and holding it in six places is six chances for one to
 * drift.
 *
 * What differs stays with the page: which endpoint it calls, and what it does
 * with the answer.
 */

import { useCallback, useEffect, useRef, useState } from "react";

export interface Loader<A extends unknown[]> {
  /** A request is in flight — what a button disables on. */
  loading: boolean;
  error: string | null;
  /** Run it again. */
  load: (...args: A) => Promise<void>;
  /** For a WRITE that reports its own failure — a star that would not save is
   *  "Couldn't save", not "Couldn't load". */
  setError: (message: string | null) => void;
}

/**
 * `run` does the fetching and keeps whatever it fetched; this keeps the loading
 * and error state around it, and calls it once on mount with no arguments (so
 * every argument it takes must have a sensible default).
 */
export function useLoader<A extends unknown[]>(
  run: (...args: A) => Promise<void>
): Loader<A> {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Held in a ref, and read only when `load` fires, so `load` itself never
  // changes identity. Pages define `run` inline, so depending on it directly
  // would hand every render a new `load` and the mount effect below — which
  // depends on `load` — would re-fetch forever.
  const latest = useRef(run);
  latest.current = run;

  const load = useCallback(async (...args: A) => {
    setLoading(true);
    setError(null);
    try {
      await latest.current(...args);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(...([] as unknown as A));
  }, [load]);

  return { loading, error, load, setError };
}
