/**
 * One pack, opened — every topic in it, in order.
 *
 * The source line is hidden on each card because every card here shares it, and
 * repeating "Rescue" thirty times down a page called Rescue is noise. The star
 * is not hidden: this is the most natural place to go through a pack and mark
 * the ones you like, which is what makes the picker's weighting worth anything.
 */

import { useState } from "react";
import Nav from "../lib/Nav";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import { useLoader } from "../lib/useLoader";
import { getPack } from "../lib/api";
import { queryParam } from "../lib/format";
import type { PackView } from "../lib/types";
import "./Notebook.css";

export default function Pack() {
  const [view, setView] = useState<PackView | null>(null);
  const id = queryParam("id");

  const { loading, error } = useLoader(async () => {
    if (!id) throw new Error("No pack asked for.");
    setView(await getPack(id));
  });

  return (
    <div className="wrap">
      <PageHeader sub={view ? `${view.cards.length} topics` : "a pack"} />
      <Nav page="notebook" />

      <a className="back" href="/notebook">
        ← All packs
      </a>

      {error ? <div className="err">{error}</div> : null}
      {loading && !view ? <div className="muted">Opening…</div> : null}

      {view ? (
        <>
          <div className="opened">
            <div className="title">
              <span className="emoji" aria-hidden="true">
                {view.emoji}
              </span>
              <h2>{view.title}</h2>
            </div>
            {view.blurb ? <div className="blurb">{view.blurb}</div> : null}
            {/* No "deal from this pack" button. The picker draws from the whole
                shelf and shows no scope, so a link that narrowed it would leave
                you on a page with a mysteriously small pool and nothing on
                screen saying why, or how to get back out of it. */}
          </div>

          {view.cards.map((card) => (
            <TopicCard key={card.ref} card={card} hideSource />
          ))}
        </>
      ) : null}
    </div>
  );
}
