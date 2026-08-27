/**
 * Stars, and the log of what you have already asked.
 *
 * Two lists that answer two different questions. The stars are "give me
 * something that definitely works" — the shortest useful list in the app. The
 * log is "what did I already ask them", which is the one thing that makes
 * repeating yourself avoidable.
 */

import { useState } from "react";
import Nav from "../lib/Nav";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import { useLoader } from "../lib/useLoader";
import { getMarks } from "../lib/api";
import type { SavedView } from "../lib/types";
import "./Notebook.css";

export default function Saved() {
  const [view, setView] = useState<SavedView | null>(null);
  const { loading, error } = useLoader(async () => setView(await getMarks()));

  /** Drop a card the moment its star is removed here — on this page the star IS
   *  the membership, so leaving it in the list would be showing an unstarred
   *  card under a heading that says starred. */
  function onStar(ref: string, starred: boolean) {
    if (starred) return;
    setView((current) =>
      current ? { ...current, starred: current.starred.filter((c) => c.ref !== ref) } : current
    );
  }

  return (
    <div className="wrap">
      <PageHeader sub={view ? `${view.starred.length} starred` : "saved"} />
      <Nav page="saved" />

      {error ? <div className="err">{error}</div> : null}

      {view ? (
        <>
          {/*
            Each list is a real <section> labelled by its heading, rather than a
            heading followed by loose siblings. One topic can legitimately be in
            BOTH lists — starred and already asked are independent facts about
            it — so "the card" is ambiguous without a container, both to a
            screen reader walking the page and to anything else addressing it.
          */}
          <section aria-labelledby="starred-heading">
            <h2 id="starred-heading">Starred</h2>
            {view.starred.length > 0 ? (
              view.starred.map((card) => (
                <TopicCard key={card.ref} card={card} onStar={onStar} />
              ))
            ) : (
              <div className="empty">
                Nothing starred yet.
                <br />
                Tap ☆ on a topic that lands well — starred topics come up three
                times as often.
              </div>
            )}
          </section>

          {view.recent.length > 0 ? (
            <section aria-labelledby="asked-heading">
              <h2 id="asked-heading">Already asked</h2>
              {view.recent.map((card) => (
                <TopicCard key={card.ref} card={card} onStar={onStar} />
              ))}
            </section>
          ) : null}

          {/*
            Marks whose topic no longer exists — a pack deleted, a topic id
            renamed in a file that was then pushed. Counted rather than listed:
            there is nothing to render and nothing to tap, but a starred count
            that silently shrinks deserves its one line of explanation.
          */}
          {view.orphaned > 0 ? (
            <div className="faint" style={{ marginTop: "var(--s4)" }}>
              {view.orphaned} mark(s) point at topics that are no longer in the
              notebook.
            </div>
          ) : null}
        </>
      ) : loading ? (
        <div className="muted">Loading…</div>
      ) : null}
    </div>
  );
}
