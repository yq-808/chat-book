/**
 * The whole app: one topic, a thumb, and a listening ear.
 *
 * The design rule this page is written to — you are in a conversation that has
 * gone quiet (or is winding down), and every extra second spent on the phone is
 * a second of the silence you are trying to end. So: no landing screen, no menu,
 * no "start" button. Opening the page deals a card.
 *
 * ## Why it is a feed and not a form
 *
 * What sits on this single screen is a card, a swipe, the two-way tone switch
 * (Fun / Real), and a one-tap Listen button in the same bottom thumb strip.
 * Tap Listen while friends are chatting, tap again when ready, and AI weaves
 * three fresh next-topic cards right into the swipeable deck.
 *
 * ## The deck
 *
 * Cards already dealt are KEPT, so going back is instant and needs no request.
 * That is what makes the gesture feel like a feed rather than a re-roll: swiping
 * down returns the card you just had, and AI-suggested cards join the exact same
 * deck so swiping up walks through all three before resuming the notebook.
 */

import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import { getPick, suggestFromAudio, type PickQuery } from "../lib/api";
import {
  blobToBase64,
  formatElapsed,
  MAX_RECORD_SECONDS,
  MIN_RECORD_MS,
  startAudioRecording,
  type ActiveRecording,
} from "../lib/audio";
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

type ListenState = "idle" | "recording" | "thinking";

interface Deck {
  /** Every view dealt this sitting, oldest first. */
  cards: PickView[];
  /** Which one is on screen. -1 before the first has landed. */
  at: number;
}

function MicIcon() {
  return (
    <svg
      className="mic-icon"
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <line x1="12" y1="17" x2="12" y2="21" />
      <line x1="9" y1="21" x2="15" y2="21" />
    </svg>
  );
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

  // Audio-listening AI state.
  const [listenState, setListenState] = useState<ListenState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [lastAiQuiet, setLastAiQuiet] = useState(false);
  const recorderRef = useRef<ActiveRecording | null>(null);
  const tickRef = useRef<number | undefined>(undefined);
  const toneRef = useRef<Tone | null>(null);
  toneRef.current = tone;
  const deckRef = useRef<Deck>(deck);
  deckRef.current = deck;

  // The sitting's memory, in a ref rather than state: it is read when a draw is
  // requested and never rendered, so putting it in state would re-render the
  // page for a value nothing on screen depends on.
  const seen = useRef<string[]>([]);

  const view = deck.at >= 0 ? deck.cards[deck.at] : null;
  const isAiView = Boolean(view?.card?.ref.startsWith("ai:"));

  const clearRecordingTimer = useCallback(() => {
    if (tickRef.current !== undefined) {
      window.clearInterval(tickRef.current);
      tickRef.current = undefined;
    }
  }, []);

  const cancelListening = useCallback(() => {
    clearRecordingTimer();
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setElapsed(0);
    setListenState("idle");
  }, [clearRecordingTimer]);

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

  /** Stop the live recording and ask AI for tailored next-topic cards. */
  const finishListening = useCallback(async () => {
    const active = recorderRef.current;
    if (!active) return;
    recorderRef.current = null;
    clearRecordingTimer();
    setElapsed(0);
    setError(null);

    try {
      const recorded = await active.stop();
      if (recorded.durationMs < MIN_RECORD_MS || recorded.blob.size < 100) {
        setListenState("idle");
        setError("Let it listen for a couple of seconds so I can catch the chat.");
        return;
      }

      setListenState("thinking");
      const audioBase64 = await blobToBase64(recorded.blob);
      const recentOpeners = deckRef.current.cards
        .map((entry) => entry.card?.topic.opener)
        .filter((opener): opener is string => Boolean(opener))
        .slice(-10);

      const result = await suggestFromAudio({
        audioBase64,
        mimeType: recorded.mimeType,
        tone: toneRef.current ?? undefined,
        recentOpeners,
      });

      setLastAiQuiet(result.quiet);
      setDeck((current) => {
        const currentView = current.at >= 0 ? current.cards[current.at] : null;
        const pool = currentView?.pool ?? 0;
        const aiViews: PickView[] = result.cards.map((card) => ({
          card,
          pool,
          wrapped: false,
          scope: { tone: toneRef.current ?? undefined },
        }));
        const insertAt = current.at >= 0 ? current.at + 1 : current.cards.length;
        const nextCards = [
          ...current.cards.slice(0, insertAt),
          ...aiViews,
          ...current.cards.slice(insertAt),
        ];
        return { cards: nextCards, at: insertAt };
      });
      setListenState("idle");
    } catch (err) {
      setListenState("idle");
      setError((err as Error).message);
    }
  }, [clearRecordingTimer]);

  /** Toggle audio listening: tap once to record, tap again to get suggestions. */
  const toggleListen = useCallback(async () => {
    if (listenState === "thinking") return;
    if (listenState === "recording") {
      await finishListening();
      return;
    }

    setError(null);
    try {
      const active = await startAudioRecording();
      recorderRef.current = active;
      setElapsed(0);
      setListenState("recording");

      const started = Date.now();
      clearRecordingTimer();
      tickRef.current = window.setInterval(() => {
        const secs = Math.floor((Date.now() - started) / 1000);
        setElapsed(secs);
        if (secs >= MAX_RECORD_SECONDS) {
          void finishListening();
        }
      }, 500);
    } catch (err) {
      setListenState("idle");
      setError((err as Error).message);
    }
  }, [listenState, finishListening, clearRecordingTimer]);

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

  useEffect(() => {
    return () => {
      window.clearTimeout(timer.current);
      cancelListening();
    };
  }, [cancelListening]);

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
    if (listenState === "recording") cancelListening();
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
   * Without this, swiping back to a card you liked would show it unliked:
   * the deck holds the card as it was dealt, and the like lives on the card.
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

  const footerLine =
    listenState === "recording"
      ? "Listening · tap again to suggest what's next"
      : listenState === "thinking"
        ? "Thinking of what to talk about next…"
        : isAiView
          ? lastAiQuiet
            ? "Quiet room · swipe up for another idea"
            : "From your chat · swipe up for next idea"
          : view
            ? `${view.pool} to choose from`
            : null;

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

      <div className={`pick-card${waiting || listenState === "thinking" ? " waiting" : ""}`}>
        {/* The element the gesture moves. Separate from `.pick-card`, which is
            the fixed stage it moves within — the stage must not move, or the
            layout below it would shift with every drag. */}
        <div className="deal" ref={cardRef}>
          {view?.card ? (
            <TopicCard
              card={view.card}
              key={view.card.ref}
              onLike={(ref, liked) => patchCard(ref, { liked })}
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

      {/* The action strip sits at the BOTTOM, because everything tappable must
          stay in the thumb's arc on a 6" phone. */}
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

        <button
          type="button"
          className={`chip tone listen${listenState === "recording" ? " recording" : ""}${listenState === "thinking" ? " thinking" : ""}`}
          disabled={listenState === "thinking"}
          aria-pressed={listenState === "recording"}
          aria-busy={listenState === "thinking"}
          aria-label={
            listenState === "recording"
              ? "Stop listening"
              : listenState === "thinking"
                ? "Thinking"
                : "Listen"
          }
          onClick={() => void toggleListen()}
        >
          {listenState === "recording" ? (
            <>
              <span className="rec-dot" aria-hidden="true" />
              <span>{formatElapsed(elapsed)}</span>
            </>
          ) : listenState === "thinking" ? (
            <span>Thinking…</span>
          ) : (
            <>
              <MicIcon />
              <span>Listen</span>
            </>
          )}
        </button>
      </div>

      {footerLine ? (
        // Kept, and it earns its line: a tone silently halves the pool, and while
        // listening or reading AI suggestions it says what the app is doing.
        <p className="pick-count">{footerLine}</p>
      ) : null}
    </div>
  );
}
