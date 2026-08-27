/**
 * The masthead every page opens with.
 *
 * `sub` is the one line that names the page; `children` land in the right-hand
 * slot for a page with a control there. Renders no wrapper of its own, so a page
 * can put a strip directly beneath without an extra node between them.
 */

import type { ReactNode } from "react";

export function PageHeader({ sub, children }: { sub?: ReactNode; children?: ReactNode }) {
  return (
    <header>
      <div>
        <h1>Chat Book</h1>
        {sub ? <div className="sub">{sub}</div> : null}
      </div>
      {children}
    </header>
  );
}
