/**
 * The front door: one topic, and a button that deals another.
 *
 * The design rule this page is written to — you are in a conversation that has
 * gone quiet, and every extra second spent on the phone is a second of the
 * silence you are trying to end. So: no landing screen, no menu, no "start"
 * button. Opening the page deals a card, and the only thing that must be within
 * reach is the one that deals the next.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import Nav from "../lib/Nav";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import { getFriends, getPick, setMark } from "../lib/api";
import { queryParam } from "../lib/format";
import type { Depth, FriendSummary, PickView } from "../lib/types";
import "./Pick.css";

/** How many recent refs are held back from the next draw. Beyond this the
 *  server reshuffles anyway, and the URL stops being a sensible place to keep
 *  them. */
const MEMORY = 40;

const DEPTHS: { id: Depth; label: string }[] = [
  { id: "light", label: "Easy" },
  { id: "medium", label: "Real" },
  { id: "deep", label: "Deep" },
];

export default function Pick() {
  const [view, setView] = useState<PickView | null>(null);
  const [friends, setFriends] = useState<FriendSummary[]>([]);
  const [friend, setFriend] = useState<string | null>(() => queryParam("friend"));
  // Set by the "Deal from this pack" button on an opened pack, never by a
  // control here — the strip is already as long as a thumb wants to scroll, and
  // narrowing to one pack is a decision you make while looking at that pack.
  const [pack, setPack] = useState<string | null>(() => queryParam("pack"));
  const [depth, setDepth] = useState<Depth | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [used, setUsed] = useState(false);

  // The sitting's memory, in a ref rather than state: it is read when a draw is
  // requested and never rendered, so putting it in state would re-render the
  // page for a value nothing on screen depends on.
  const seen = useRef<string[]>([]);

  const deal = useCallback(
    async (
      scope: { friend: string | null; pack: string | null; depth: Depth | null },
      fresh: boolean
    ) => {
      setWaiting(true);
      setError(null);
      setUsed(false);
      if (fresh) seen.current = [];
      try {
        const next = await getPick({
          friend: scope.friend ?? undefined,
          pack: scope.pack ?? undefined,
          depth: scope.depth ?? undefined,
          exclude: seen.current,
        });
        if (next.card) {
          seen.current = [next.card.ref, ...seen.current].slice(0, MEMORY);
          // The server reshuffled because everything had been seen; forget the
          // sitting so the client's list agrees with what the server will do
          // next, rather than immediately asking it to reshuffle again.
          if (next.wrapped) seen.current = [next.card.ref];
        }
        setView(next);
      } catch (err) {
        setError((err as Error).message);
      } finally {
        setWaiting(false);
      }
    },
    []
  );

  // Deal on open. This is the whole point of the page, so it happens before any
  // interaction — including before the friends list has loaded.
  useEffect(() => {
    void deal({ friend: queryParam("friend"), pack: queryParam("pack"), depth: null }, true);
  }, [deal]);

  useEffect(() => {
    void getFriends()
      .then((people) => setFriends(people.friends))
      .catch(() => {
        /* the picker works without the scope strip; don't let it take the page */
      });
  }, []);

  // Space / → deals another, for the laptop case. Ignored while typing, though
  // there is nothing to type into here — the guard is for when there is.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === " " || event.key === "ArrowRight") {
        event.preventDefault();
        void deal({ friend, pack, depth }, false);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [deal, friend, pack, depth]);

  /** Change scope, and put it in the URL so a reload — or a bookmark — keeps it. */
  function scopeTo(next: {
    friend?: string | null;
    pack?: string | null;
    depth?: Depth | null;
  }) {
    const nextFriend = next.friend === undefined ? friend : next.friend;
    // Choosing a person clears a pack narrowing and vice versa: they are two
    // answers to "where should this come from", and holding both would silently
    // intersect them into a pool of almost nothing.
    const nextPack =
      next.pack !== undefined ? next.pack : next.friend !== undefined ? null : pack;
    const nextDepth = next.depth === undefined ? depth : next.depth;
    setFriend(nextFriend);
    setPack(nextPack);
    setDepth(nextDepth);

    const params = new URLSearchParams();
    if (nextFriend) params.set("friend", nextFriend);
    if (nextPack) params.set("pack", nextPack);
    const qs = params.toString();
    window.history.replaceState(null, "", qs ? `/?${qs}` : "/");

    void deal({ friend: nextFriend, pack: nextPack, depth: nextDepth }, true);
  }

  /** Mark the card used, so the picker rests it for six weeks. */
  async function markUsed() {
    if (!view?.card) return;
    const next = !used;
    setUsed(next);
    try {
      await setMark(view.card.ref, { used: next });
    } catch {
      setUsed(!next);
      setError("Couldn't save that.");
    }
  }

  const scopeName = view?.scope.label ?? friends.find((f) => f.id === friend)?.name;

  return (
    <div className="wrap">
      <PageHeader sub={scopeName ? `with ${scopeName}` : "something to talk about"} />
      <Nav page="pick" />

      <div className="strip" role="group" aria-label="Who you're with">
        {/* Only present when arrived at from a pack. Tapping it clears the
            narrowing, which is the only thing you would want to do with it. */}
        {pack ? (
          <button
            type="button"
            className="chip on"
            title="Stop drawing from just this pack"
            onClick={() => scopeTo({ pack: null })}
          >
            {pack} ✕
          </button>
        ) : null}
        <button
          type="button"
          className={`chip${friend === null && pack === null ? " on" : ""}`}
          onClick={() => scopeTo({ friend: null, pack: null })}
        >
          Anyone
        </button>
        {friends.map((person) => (
          <button
            key={person.id}
            type="button"
            className={`chip${friend === person.id ? " on" : ""}`}
            onClick={() => scopeTo({ friend: person.id })}
          >
            <span aria-hidden="true">{person.emoji ?? "·"}</span>
            {person.name}
          </button>
        ))}

        <span className="divider" aria-hidden="true" />

        {DEPTHS.map((option) => (
          <button
            key={option.id}
            type="button"
            className={`chip${depth === option.id ? " on" : ""}`}
            // Tapping the active depth clears it — otherwise "any depth" would
            // need a fourth chip saying nothing, and the strip is already long.
            onClick={() => scopeTo({ depth: depth === option.id ? null : option.id })}
          >
            {option.label}
          </button>
        ))}
      </div>

      {/*
        The friend's `avoid` list, above the card rather than below it. It is the
        one thing here you need BEFORE you say anything, and a caution you scroll
        to is a caution you read afterwards.
      */}
      {view && view.avoid.length > 0 ? (
        <div className="note">
          <b>Steer clear</b>
          {view.avoid.join(" · ")}
        </div>
      ) : null}

      {error ? <div className="err">{error}</div> : null}

      <div className={`pick-card${waiting ? " waiting" : ""}`}>
        {view?.card ? (
          <TopicCard card={view.card} big key={view.card.ref} />
        ) : view && !waiting ? (
          <div className="empty">
            Nothing to deal here.
            <br />
            {friend || pack || depth ? (
              <>
                Try{" "}
                <button
                  type="button"
                  className="ghost"
                  onClick={() => scopeTo({ friend: null, pack: null, depth: null })}
                >
                  anyone, any depth
                </button>
                .
              </>
            ) : (
              <>
                The notebook is empty — seed it with <code>pnpm seed</code>, then{" "}
                <code>pnpm push</code>.
              </>
            )}
          </div>
        ) : null}
      </div>

      <div className="pick-actions">
        <button
          type="button"
          className="primary another"
          disabled={waiting}
          onClick={() => void deal({ friend, pack, depth }, false)}
        >
          Another
        </button>
        <button
          type="button"
          className={`used${used ? " on" : ""}`}
          disabled={!view?.card}
          title="Mark it used, so it won't come back for six weeks"
          onClick={() => void markUsed()}
        >
          {used ? "✓ Used" : "Used it"}
        </button>
      </div>

      {view ? (
        <div className="pick-count">
          <span>
            {view.pool} to choose from
            {view.resting > 0 ? ` · ${view.resting} resting` : ""}
          </span>
          <a href="/notebook">Browse the notebook →</a>
        </div>
      ) : null}
    </div>
  );
}
