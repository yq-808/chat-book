import { useEffect, useState } from "react";
import { getModules } from "./api";
import type { NavEntry } from "./types";

/**
 * The bottom bar.
 *
 * Its entries come from the server's module registry rather than being written
 * here, because the module set is a RUNTIME choice: one build serves every
 * configuration, so a hardcoded row would link to a page this deployment does
 * not serve.
 *
 * A failed fetch renders NOTHING rather than a guess. The bar is navigation, and
 * navigation that might be wrong is worse than navigation that is absent — every
 * page still works, and the browser's back button still does.
 */
export default function Nav({ page }: { page: string }) {
  const [entries, setEntries] = useState<NavEntry[]>([]);

  useEffect(() => {
    let cancelled = false;
    void getModules()
      .then((mods) => {
        if (!cancelled) setEntries(mods.nav);
      })
      .catch(() => {
        /* no bar rather than a wrong one */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (entries.length === 0) return null;

  return (
    <nav className="bar">
      {entries.map((entry) => (
        <a
          key={entry.href}
          href={entry.href}
          className={page === entry.page ? "active" : undefined}
          aria-current={page === entry.page ? "page" : undefined}
        >
          <span className="icon" aria-hidden="true">
            {entry.icon}
          </span>
          {entry.label}
        </a>
      ))}
    </nav>
  );
}
