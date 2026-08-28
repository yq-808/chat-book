/**
 * The front door: one topic, and a thumb.
 *
 * The design rule this page is written to — you are in a conversation that has
 * gone quiet, and every extra second spent on the phone is a second of the
 * silence you are trying to end. So: no landing screen, no menu, no "start"
 * button. Opening the page deals a card.
 *
 * ## Why it is a feed and not a form
 *
 * There used to be a strip of scope controls up here: who you are with, which
 * pack, how deep. Every one of them was a decision to make BEFORE the app did
 * the thing it exists to do, and they were being made mid-sentence, one-handed.
 * What is left is the shape of a feed — swipe up for the next card, down for the
 * one before — plus a single two-way dimension, because "do I want this light or
 * do I want this real" is the only question anyone can answer in two seconds.
 *
 * ## The deck
 *
 * Cards already dealt are KEPT, so Back is instant and needs no request. That is
 * what makes the gesture feel like a feed rather than a re-roll: swiping down
 * has to return the card you just had, not another draw that happens to be
 * nearby. `at` is where in the deck you are looking; Next walks forward through
 * what is already there and only fetches when it reaches the end.
 */

import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";
import Nav from "../lib/Nav";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import { getPick, type PickQuery } from "../lib/api";
import type { PickView, Tone, TopicCard as Card } from "../lib/types";
import "./Pick.css";

/** How many recent refs are held back from the next draw. Beyond this the
 *  server reshuffles anyway. */
const MEMORY = 40;

/** How far a thumb has to travel before a drag counts as a swipe. Below this it
 *  is a tap that wandered, and turning those into card changes makes the page
 *  feel like it is reacting to things you did not do. */
const SWIPE_PX = 48;

/**
 * The one dimension.
 *
 * Two buttons, not three: a third grade is a decision, and the whole argument of
 * this page is that there is no time to make one. `fun` and `real` between them
 * cover every topic in the notebook, so neither side hides anything — see
 * `TONES` in `src/modules/pick/pick.ts`, which is where the mapping onto the
 * content's `depth` actually lives.
 */
const TONE_BUTTONS: { id: Tone; label: string }[] = [
  { id: "fun", label: "Fun" },
  { id: "real", label: "Real" },
];

interface Deck {
  /** Every view dealt this sitting, oldest first. */
  cards: PickView[];
  /** Which one is on screen. -1 before the first has landed. */
  at: number;
}

export default function Pick() {
  const [deck, setDeck] = useState<Deck>({ cards: [], at: -1 });
  const [tone, setTone] = useState<Tone | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The swipe hint retires itself the first time you move through the deck by
  // any means. A permanent instruction is chrome; one that leaves once it has
  // been understood is a hint.
  const [moved, setMoved] = useState(false);

  // The sitting's memory, in a ref rather than state: it is read when a draw is
  // requested and never rendered, so putting it in state would re-render the
  // page for a value nothing on screen depends on.
  const seen = useRef<string[]>([]);

  const view = deck.at >= 0 ? deck.cards[deck.at] : null;

  /**
   * Fetch one more card and put it at the end of the deck.
   *
   * `restart` throws the deck away, which is what changing the tone does: the
   * cards behind you were drawn under a question you are no longer asking, and
   * swiping back into them would quietly contradict the button you just pressed.
   */
  const deal = useCallback(async (query: PickQuery, restart: boolean) => {
    setWaiting(true);
    setError(null);
    if (restart) seen.current = [];
    try {
      const next = await getPick({ ...query, exclude: seen.current });
      if (next.card) {
        seen.current = [next.card.ref, ...seen.current].slice(0, MEMORY);
        // The server reshuffled because everything had been seen; forget the
        // sitting so the client's list agrees with what the server will do next,
        // rather than immediately asking it to reshuffle again.
        if (next.wrapped) seen.current = [next.card.ref];
      }
      setDeck((current) => {
        const base = restart ? [] : current.cards;
        return { cards: [...base, next], at: base.length };
      });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setWaiting(false);
    }
  }, []);

  // Deal on open. This is the whole point of the page, so it happens before any
  // interaction at all.
  useEffect(() => {
    void deal({}, true);
  }, [deal]);

  /** Forward: through the deck first, and only then to the server. */
  const forward = useCallback(() => {
    setMoved(true);
    // Read from `deck` rather than from a functional update: dealing is a side
    // effect, and a state updater that fires one would run it twice under
    // StrictMode — two requests, two cards, one of them thrown away unseen.
    if (deck.at < deck.cards.length - 1) setDeck({ ...deck, at: deck.at + 1 });
    else void deal({ tone: tone ?? undefined }, false);
  }, [deck, deal, tone]);

  const back = useCallback(() => {
    setMoved(true);
    setDeck((current) => ({ ...current, at: Math.max(0, current.at - 1) }));
  }, []);

  // The laptop's version of the same two gestures.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.target instanceof HTMLInputElement) return;
      if (event.key === " " || event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        forward();
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        back();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [forward, back]);

  /**
   * The swipe.
   *
   * Measured on touchend rather than tracked live, because nothing on screen
   * follows the finger — the card changes or it does not, and a per-frame
   * handler would only be there to compute the same delta more often.
   *
   * The scroll check is what stops a swipe firing when the gesture was the
   * page scrolling instead: a long card on a small phone genuinely does scroll,
   * and dragging it up must not also deal the next topic.
   */
  const touch = useRef<{ x: number; y: number; scroll: number } | null>(null);

  function onTouchStart(event: TouchEvent) {
    const point = event.changedTouches[0];
    touch.current = { x: point.clientX, y: point.clientY, scroll: window.scrollY };
  }

  function onTouchEnd(event: TouchEvent) {
    const start = touch.current;
    touch.current = null;
    if (!start || window.scrollY !== start.scroll) return;

    const point = event.changedTouches[0];
    const dy = point.clientY - start.y;
    const dx = point.clientX - start.x;
    // Comfortably vertical, or it was a sideways drag on the tone strip.
    if (Math.abs(dy) < SWIPE_PX || Math.abs(dy) < Math.abs(dx) * 1.5) return;

    if (dy < 0) forward();
    else back();
  }

  /** Change the tone, and start the deck again under it. */
  function chooseTone(next: Tone) {
    // Tapping the side you are already on clears it, which is how "either kind"
    // is reachable from two buttons without a third that says nothing.
    const chosen = tone === next ? null : next;
    setTone(chosen);
    void deal({ tone: chosen ?? undefined }, true);
  }

  /**
   * Write a mark back into the deck entry that holds it.
   *
   * Without this, swiping back to a card you starred would show it unstarred:
   * the deck holds the card as it was dealt, and the star lives on the card.
   */
  function patchCard(ref: string, change: Partial<Card>) {
    setDeck((current) => ({
      ...current,
      cards: current.cards.map((entry) =>
        entry.card && entry.card.ref === ref
          ? { ...entry, card: { ...entry.card, ...change } }
          : entry
      ),
    }));
  }

  return (
    <div className="wrap pick">
      <PageHeader sub="something to talk about" />
      <Nav page="pick" />

      <div className="strip" role="group" aria-label="What kind of topic">
        {TONE_BUTTONS.map((option) => (
          <button
            key={option.id}
            type="button"
            className={`chip tone${tone === option.id ? " on" : ""}`}
            aria-pressed={tone === option.id}
            onClick={() => chooseTone(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>

      {error ? <div className="err">{error}</div> : null}

      <div
        className={`pick-card${waiting ? " waiting" : ""}`}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
      >
        {view?.card ? (
          <TopicCard
            card={view.card}
            big
            showUsed
            key={view.card.ref}
            onStar={(ref, starred) => patchCard(ref, { starred })}
            onUsed={(ref, used) =>
              patchCard(ref, {
                usedAt: used ? new Date().toISOString().slice(0, 10) : undefined,
              })
            }
          />
        ) : view && !waiting ? (
          <div className="empty">
            Nothing to deal here.
            <br />
            {tone ? (
              <>
                Try{" "}
                <button type="button" className="ghost" onClick={() => chooseTone(tone)}>
                  either kind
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

      {view?.card && !moved ? (
        <div className="swipe-hint" aria-hidden="true">
          swipe up for the next one
        </div>
      ) : null}

      {/* Back and Next, and nothing else. Both are at the bottom because the top
          of a 6" phone is not reachable with the hand holding it, and Next is
          the wide one because it is the button pressed ninety percent of the
          time — a thumb finds a wide target without being aimed. */}
      <div className="pick-actions">
        <button type="button" className="back-btn" disabled={deck.at <= 0} onClick={back}>
          Back
        </button>
        <button type="button" className="primary next" disabled={waiting} onClick={forward}>
          Next
        </button>
      </div>

      {view ? (
        <div className="pick-count">
          {/* Kept, and it earns its line more than it used to: a tone silently
              halves the pool, and this is the only thing on screen that says
              whether you are looking at the whole notebook or a slice of it. */}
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
