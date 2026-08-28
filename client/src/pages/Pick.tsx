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
 * There used to be a strip of scope controls up here — who you are with, which
 * pack, how deep — and under the card, a bottom bar and a pair of Back/Next
 * buttons. All of it is gone. The controls were decisions to make BEFORE the app
 * did the thing it exists to do; the bar was four destinations on a screen with
 * one job; the buttons were the gesture written out longhand.
 *
 * What is left is a card, a swipe, and a single two-way dimension, because "do I
 * want this light or do I want this real" is the only question anyone can answer
 * in two seconds. The rest of the app is one link at the foot of the page, which
 * is where you go looking for it: after the conversation, not during it.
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
   * Decided during `touchmove` and fired the moment the threshold is crossed,
   * rather than measured at `touchend`. Two reasons, and the first is why the
   * first version of this did not work on a phone at all:
   *
   *  1. **iOS does not always send a `touchend`.** The moment Safari decides a
   *     drag belongs to the page rather than the app it sends `touchcancel`
   *     instead, and a handler that waits for `touchend` simply never runs.
   *     `touch-action: pan-x` on the page (see `Pick.css`) is the other half of
   *     that fix: it stops Safari claiming a vertical drag in the first place.
   *  2. The card changing under the finger — rather than after it lifts — is
   *     what makes the gesture feel like the app is being moved rather than
   *     asked. That is the whole difference between this and a button.
   *
   * `fired` locks the rest of the gesture out, so one long drag is one card.
   */
  const touch = useRef<{ x: number; y: number; fired: boolean } | null>(null);

  function onTouchStart(event: TouchEvent) {
    const point = event.changedTouches[0];
    touch.current = { x: point.clientX, y: point.clientY, fired: false };
  }

  function onTouchMove(event: TouchEvent) {
    const start = touch.current;
    if (!start || start.fired) return;

    const point = event.changedTouches[0];
    const dy = point.clientY - start.y;
    const dx = point.clientX - start.x;
    // Comfortably vertical, or it was a sideways drag across the tone strip.
    if (Math.abs(dy) < SWIPE_PX || Math.abs(dy) < Math.abs(dx) * 1.5) return;

    start.fired = true;
    if (dy < 0) forward();
    else back();
  }

  /** `touchcancel` matters as much as `touchend` here — see above. */
  function onTouchEnd() {
    touch.current = null;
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
    // The gesture surface is the whole page, not the card. A thumb swipes where
    // the thumb already is — near the bottom, over empty paper — and a swipe
    // that only counts inside the card's own box is a swipe that misses.
    <div
      className="wrap pick"
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <PageHeader sub="something to talk about" />

      {/*
        No bottom bar on this page, and no Back/Next either.
        The bar is four destinations for a screen that has one job, and the two
        buttons were the gesture written out longhand — both were chrome around
        a card that is meant to be the whole of it. The notebook, the people and
        the stars are one link away at the foot of the page, which is where you
        go looking for them: after the conversation, not during it.
      */}

      {error ? <div className="err">{error}</div> : null}

      <div className={`pick-card${waiting ? " waiting" : ""}`}>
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

      {/* Both are rendered and CSS shows one, because which is TRUE depends on
          the pointer rather than on anything the server knows. Saying "swipe" to
          a laptop is an instruction that does not work, and with no buttons left
          on the page there is nothing else to discover it from. */}
      {view?.card && !moved ? (
        <div className="swipe-hint" aria-hidden="true">
          <span className="by-touch">swipe up for the next one · down to go back</span>
          <span className="by-pointer">↓ or space for the next one · ↑ to go back</span>
        </div>
      ) : null}

      {/* The tone strip sits at the BOTTOM, because it is now the only thing on
          the page you tap, and the top of a 6" phone is not reachable with the
          hand holding it. */}
      <div className="strip tones" role="group" aria-label="What kind of topic">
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
