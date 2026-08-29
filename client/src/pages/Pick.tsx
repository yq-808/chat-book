/**
 * The whole app: one topic, and a thumb.
 *
 * The design rule this page is written to — you are in a conversation that has
 * gone quiet, and every extra second spent on the phone is a second of the
 * silence you are trying to end. So: no landing screen, no menu, no "start"
 * button. Opening the page deals a card.
 *
 * ## Why it is a feed and not a form
 *
 * There used to be a strip of scope controls up here — who you are with, which
 * pack, how deep — and under the card, a bottom bar, a pair of Back/Next buttons
 * and a link out to four other pages. All of it is gone. The controls were
 * decisions to make BEFORE the app did the thing it exists to do; the bar and
 * the link were destinations on a screen with one job; the buttons were the
 * gesture written out longhand.
 *
 * What is left is a card, a swipe, and a single two-way dimension, because "do I
 * want this light or do I want this real" is the only question anyone can answer
 * in two seconds.
 *
 * ## The deck
 *
 * Cards already dealt are KEPT, so going back is instant and needs no request.
 * That is what makes the gesture feel like a feed rather than a re-roll: swiping
 * down has to return the card you just had, not another draw that happens to be
 * nearby. `at` is where in the deck you are looking; forward walks through what
 * is already there and only fetches when it reaches the end.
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

/** How far the thumb has to have travelled, when it LIFTS, for the drag to
 *  count as a swipe. Below this it is a tap that wandered, and turning those
 *  into card changes makes the page feel like it is reacting to things you did
 *  not do. */
const SWIPE_PX = 48;

/** How far a drag has to go before it is committed to an axis. Under this it is
 *  still ambiguous, and guessing early is what makes a sideways flick on the
 *  tone strip throw the card away. */
const AXIS_PX = 8;

/** How much of a drag survives when there is nothing behind you. Not zero: a
 *  gesture that does nothing at all reads as a dead screen, and this reads as
 *  the end of the deck. */
const RUBBER = 0.28;

/** The card leaving, the card arriving, and the card falling back when the drag
 *  was too small to count. */
const EXIT_MS = 170;
const ENTER_MS = 240;
const SPRING_MS = 220;
/** How far below (or above) its resting place the next card starts. */
const ENTER_PX = 90;

const reducedMotion = (): boolean =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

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

  /* ---------------------------------------------------------------------- *
   * The motion.
   *
   * The card is moved by hand rather than by a CSS class, because for most of
   * the gesture its position is a continuous function of where the thumb is —
   * something no class can express. React never writes `style` on this element,
   * so what is set here survives a re-render.
   * ---------------------------------------------------------------------- */

  const cardRef = useRef<HTMLDivElement>(null);

  /** Put the card at `y`, fading as it goes. `ms` of 0 means "now". */
  const place = useCallback((y: number, opacity: number, ms: number) => {
    const el = cardRef.current;
    if (!el) return;
    el.style.transition =
      ms > 0
        ? `transform ${ms}ms cubic-bezier(0.22, 0.61, 0.36, 1), opacity ${ms}ms ease`
        : "none";
    el.style.transform = y === 0 ? "" : `translate3d(0, ${y}px, 0)`;
    el.style.opacity = String(opacity);
  }, []);

  /** How much a card fades on its way out of the way. Never to nothing while it
   *  is still under the thumb — a card you are holding must stay readable. */
  const fade = (y: number): number => 1 - Math.min(Math.abs(y) / 420, 0.45);

  /** Back to the middle: the drag was too small, or there was nothing behind. */
  const settle = useCallback(() => place(0, 1, SPRING_MS), [place]);

  /** The new card arriving, from the side the old one left towards. */
  const enter = useCallback(
    (dir: 1 | -1) => {
      if (reducedMotion()) {
        place(0, 1, 0);
        return;
      }
      place(dir === 1 ? ENTER_PX : -ENTER_PX, 0, 0);
      // Two frames: the first commits the starting position with no transition,
      // the second animates away from it. One frame is not reliably enough for
      // the browser to have taken the first as a starting value.
      requestAnimationFrame(() => requestAnimationFrame(() => place(0, 1, ENTER_MS)));
    },
    [place]
  );

  /**
   * Where the deck is on screen, and what it is doing.
   *
   * `shown` is the position the card in the DOM belongs to, so the effect below
   * can tell a real move from a re-render. `pending` is the direction of a move
   * that has been started but not landed — a forward at the end of the deck has
   * to wait for the server — and `busy` locks the gesture out while it does.
   */
  const shown = useRef(-1);
  const pending = useRef<1 | -1 | null>(null);
  const busy = useRef(false);
  const timer = useRef<number | undefined>(undefined);

  /**
   * Commit the swipe: throw the card the way it was going, and only then move.
   *
   * The move happens after the animation rather than with it, because the card
   * that replaces this one may not exist yet — the deck's last card has to be
   * fetched. Leaving the gap here means the new card arrives to an empty stage
   * instead of cutting across the old one halfway out.
   */
  const commit = useCallback(
    (dir: 1 | -1) => {
      if (busy.current) return;
      busy.current = true;
      pending.current = dir;

      const distance = (cardRef.current?.offsetHeight ?? 320) + 60;
      const ms = reducedMotion() ? 0 : EXIT_MS;
      place(dir === 1 ? -distance : distance, 0, ms);

      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        if (dir === 1) forward();
        else back();
      }, ms);
    },
    [place, forward, back]
  );

  // The one place the animation and the state meet. A change of position is a
  // card that has actually landed, so it comes in; a pending move that did NOT
  // land (the draw failed) puts the card back rather than leaving the page bare.
  useEffect(() => {
    if (deck.at !== shown.current) {
      shown.current = deck.at;
      const dir = pending.current ?? 1;
      pending.current = null;
      busy.current = false;
      enter(dir);
    } else if (pending.current !== null && !waiting) {
      pending.current = null;
      busy.current = false;
      settle();
    }
  }, [deck, waiting, enter, settle]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  // The laptop's version of the same two gestures. No exit animation: there was
  // no thumb throwing the card anywhere, so the new one simply arrives.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.target instanceof HTMLInputElement) return;
      if (busy.current) return;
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
   * The card follows the thumb for the whole drag and is only dealt with when
   * the thumb LIFTS: past the threshold it carries on the way it was going,
   * short of it it falls back. That is the difference between moving something
   * and pressing a button, and it is worth the bookkeeping.
   *
   * Two things here are not optional on a real phone:
   *
   *  1. **`touch-action: pan-x` on the page** (see `Pick.css`). The moment
   *     Safari decides a vertical drag belongs to the page it takes the gesture
   *     and sends `touchcancel`, and everything below simply never runs. The
   *     first version of this shipped without it and was dead in the hand while
   *     working perfectly in every desktop browser.
   *  2. **`touchcancel` is handled exactly like `touchend`.** It is not an
   *     error path — it is how a gesture ends when something else claims it, and
   *     dropping it would leave the card stranded wherever the thumb was.
   *
   * The axis is decided once, after `AXIS_PX` of travel, and never revisited: a
   * drag that starts sideways belongs to the browser for its whole life, or a
   * scroll along the tone strip would end up throwing the card away.
   */
  const touch = useRef<{ x: number; y: number; dy: number; axis: "x" | "y" | null } | null>(
    null
  );

  function onTouchStart(event: TouchEvent) {
    if (busy.current) return;
    const point = event.changedTouches[0];
    touch.current = { x: point.clientX, y: point.clientY, dy: 0, axis: null };
  }

  function onTouchMove(event: TouchEvent) {
    const start = touch.current;
    if (!start) return;

    const point = event.changedTouches[0];
    const dx = point.clientX - start.x;
    const dy = point.clientY - start.y;

    if (start.axis === null) {
      if (Math.abs(dx) < AXIS_PX && Math.abs(dy) < AXIS_PX) return;
      start.axis = Math.abs(dy) > Math.abs(dx) ? "y" : "x";
    }
    if (start.axis === "x") return;

    // Dragging down at the front of the deck: there is nothing behind you, so
    // the card resists rather than promising a move that cannot happen.
    const offset = dy > 0 && deck.at <= 0 ? dy * RUBBER : dy;
    start.dy = offset;
    place(offset, fade(offset), 0);
  }

  /** `touchcancel` arrives here too — see the note above. */
  function onTouchEnd() {
    const start = touch.current;
    touch.current = null;
    if (!start || start.axis !== "y") return;

    if (start.dy <= -SWIPE_PX) commit(1);
    else if (start.dy >= SWIPE_PX && deck.at > 0) commit(-1);
    else if (start.dy !== 0) settle();
  }

  /** Change the tone, and start the deck again under it. */
  function chooseTone(next: Tone) {
    // Tapping the side you are already on clears it, which is how "either kind"
    // is reachable from two buttons without a third that says nothing.
    const chosen = tone === next ? null : next;
    setTone(chosen);
    // The deck is about to be replaced, so the card on screen is leaving whether
    // it is animated or not; this just stops it from being left mid-drag.
    settle();
    shown.current = -1;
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

      {error ? <div className="err">{error}</div> : null}

      <div className={`pick-card${waiting ? " waiting" : ""}`}>
        {/* The element the gesture moves. Separate from `.pick-card`, which is
            the fixed stage it moves within — the stage must not move, or the
            layout below it would shift with every drag. */}
        <div className="deal" ref={cardRef}>
          {view?.card ? (
            <TopicCard
              card={view.card}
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
        // Kept, and it earns its line: a tone silently halves the pool, and this
        // is the only thing on screen that says whether you are looking at the
        // whole notebook or a slice of it.
        <p className="pick-count">
          {view.pool} to choose from
          {view.resting > 0 ? ` · ${view.resting} resting` : ""}
        </p>
      ) : null}
    </div>
  );
}
