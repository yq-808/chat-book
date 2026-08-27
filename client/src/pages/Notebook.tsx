/**
 * The shelf: every shared pack, as tiles.
 *
 * A browsing page, not an in-the-moment one — this is where you go when you have
 * a minute to see what is in the notebook, which is a different mood from the
 * picker and is why it is a separate page rather than a drawer on that one.
 */

import { useState } from "react";
import Nav from "../lib/Nav";
import { PageHeader } from "../lib/PageHeader";
import { useLoader } from "../lib/useLoader";
import { getPacks } from "../lib/api";
import type { ShelfView } from "../lib/types";
import "./Notebook.css";

export default function Notebook() {
  const [view, setView] = useState<ShelfView | null>(null);
  const { loading, error } = useLoader(async () => setView(await getPacks()));

  const total = view?.packs.reduce((sum, pack) => sum + pack.count, 0) ?? 0;

  return (
    <div className="wrap">
      <PageHeader
        sub={view ? `${view.packs.length} packs · ${total} topics` : "the shelf"}
      />
      <Nav page="notebook" />

      {error ? <div className="err">{error}</div> : null}

      {/*
        Malformed pack files, reported rather than swallowed. These are uploaded
        by hand, so a pack that will not parse is one the holder believes is
        live — and a shelf that quietly shows seven of eight is how that stays
        unnoticed for a month.
      */}
      {view && view.problems.length > 0 ? (
        <div className="note">
          <b>{view.problems.length} file(s) couldn&rsquo;t be read</b>
          {view.problems.join(" · ")}
        </div>
      ) : null}

      {view && view.packs.length > 0 ? (
        <div className="shelf">
          {view.packs.map((pack) => (
            <a className="tile" key={pack.id} href={`/pack?id=${encodeURIComponent(pack.id)}`}>
              <span className="emoji" aria-hidden="true">
                {pack.emoji}
              </span>
              <div className="name">{pack.title}</div>
              <div className="blurb">{pack.blurb}</div>
              <div className="meta">
                {pack.count} topics
                {pack.starred > 0 ? <span className="stars"> · ★{pack.starred}</span> : null}
              </div>
            </a>
          ))}
        </div>
      ) : !loading && view ? (
        <div className="empty">
          The shelf is empty.
          <br />
          Run <code>pnpm seed</code> to write a starter notebook, then{" "}
          <code>pnpm push</code> to upload it.
        </div>
      ) : null}
    </div>
  );
}
