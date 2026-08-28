/**
 * One person, opened: what you have ready for them, and what to keep off.
 *
 * The `avoid` list is rendered first, above their name's own topics, and it is
 * the reason a per-person page exists rather than just a filter on the picker.
 * A notebook that only records what to say will eventually hand you a cheerful
 * question about someone's job three weeks after they lost it.
 */

import { useState } from "react";
import Nav from "../lib/Nav";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import { useLoader } from "../lib/useLoader";
import { getFriend, getPacks } from "../lib/api";
import { ago, queryParam } from "../lib/format";
import type { FriendView, PackSummary } from "../lib/types";
import "./Notebook.css";

export default function Friend() {
  const [view, setView] = useState<FriendView | null>(null);
  const [packs, setPacks] = useState<PackSummary[]>([]);
  const id = queryParam("id");

  const { loading, error } = useLoader(async () => {
    if (!id) throw new Error("No one asked for.");
    // Both at once. The shelf is only needed to turn this person's pack IDS into
    // titles — the friends module deliberately does not resolve them, since that
    // would mean reading the notebook module's objects — and waiting for it in
    // sequence would delay the half of the page that matters.
    const [friend, shelf] = await Promise.all([getFriend(id), getPacks().catch(() => null)]);
    setView(friend);
    if (shelf) setPacks(shelf.packs);
  });

  const packTitle = (packId: string): string =>
    packs.find((p) => p.id === packId)?.title ?? packId;

  return (
    <div className="wrap">
      <PageHeader sub={view ? view.name : "someone"} />
      <Nav page="friends" />

      <a className="back" href="/friends">
        ← Everyone
      </a>

      {error ? <div className="err">{error}</div> : null}
      {loading && !view ? <div className="muted">Opening…</div> : null}

      {view ? (
        <>
          <div className="opened">
            <div className="title">
              <span className="emoji" aria-hidden="true">
                {view.emoji ?? "·"}
              </span>
              <h2>{view.name}</h2>
            </div>
            {view.note ? <div className="blurb">{view.note}</div> : null}
            <div className="blurb">
              Last asked something: {view.lastUsed ? ago(view.lastUsed) : "never"}
            </div>
            {/* No "pick for this person" button: the picker has one dimension
                and no scope, so this page is where their topics and their avoid
                list are read. `pnpm pick --friend <id>` still scopes a draw —
                the protocol is intact, it just has no button on the phone. */}
          </div>

          {view.avoid.length > 0 ? (
            <div className="note">
              <b>Steer clear</b>
              {view.avoid.map((item) => (
                <div key={item}>{item}</div>
              ))}
            </div>
          ) : null}

          {view.packs.length > 0 ? (
            <>
              <h2>Also draws from</h2>
              <div className="strip">
                {view.packs.map((packId) => (
                  <a
                    className="chip"
                    key={packId}
                    href={`/pack?id=${encodeURIComponent(packId)}`}
                  >
                    {packTitle(packId)}
                  </a>
                ))}
              </div>
            </>
          ) : null}

          <h2>Written for {view.name}</h2>
          {view.cards.length > 0 ? (
            view.cards.map((card) => <TopicCard key={card.ref} card={card} hideSource />)
          ) : (
            <div className="empty">
              Nothing specific yet — {view.name} draws from the shared packs.
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
