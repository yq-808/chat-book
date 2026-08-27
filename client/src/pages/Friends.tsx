/**
 * Everyone in the notebook.
 *
 * The column on the right is "last talked", and it is the reason this page is
 * worth having as well as the picker. Scanning it tells you something the picker
 * never will: who you have not spoken to in four months. That is a different and
 * arguably better use of the app than rescuing a silence — it is preventing one.
 */

import { useState } from "react";
import Nav from "../lib/Nav";
import { PageHeader } from "../lib/PageHeader";
import { useLoader } from "../lib/useLoader";
import { getFriends } from "../lib/api";
import { ago } from "../lib/format";
import type { PeopleView } from "../lib/types";
import "./Notebook.css";

export default function Friends() {
  const [view, setView] = useState<PeopleView | null>(null);
  const { loading, error } = useLoader(async () => setView(await getFriends()));

  return (
    <div className="wrap">
      <PageHeader sub={view ? `${view.friends.length} people` : "the people"} />
      <Nav page="friends" />

      {error ? <div className="err">{error}</div> : null}

      {view && view.problems.length > 0 ? (
        <div className="note">
          <b>{view.problems.length} file(s) couldn&rsquo;t be read</b>
          {view.problems.join(" · ")}
        </div>
      ) : null}

      {view && view.friends.length > 0
        ? view.friends.map((person) => (
            <a
              className="person"
              key={person.id}
              href={`/friend?id=${encodeURIComponent(person.id)}`}
            >
              <span className="avatar" aria-hidden="true">
                {person.emoji ?? "·"}
              </span>
              <span className="who">
                <span className="name">{person.name}</span>
                {person.note ? <p className="note">{person.note}</p> : null}
              </span>
              <span className="when">
                {person.count} for them
                <br />
                {person.lastUsed ? ago(person.lastUsed) : "never asked"}
              </span>
            </a>
          ))
        : !loading && view ? (
            <div className="empty">
              No one here yet.
              <br />
              Add a file at <code>data/friends/&lt;name&gt;.json</code>, then{" "}
              <code>pnpm push</code>.
            </div>
          ) : null}
    </div>
  );
}
