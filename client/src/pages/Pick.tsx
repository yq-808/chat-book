/**
 * The whole app: one topic, a thumb, and an ambient ear in the background.
 *
 * The design rule this page is written to — you are in a conversation that has
 * gone quiet (or is winding down), and every extra second spent on the phone is
 * a second of the silence you are trying to end. So: no landing screen, no menu,
 * no "start" or "listen" button. Opening the page deals a card immediately and
 * quietly listens in the background when AI listening is configured, weaving
 * fresh next-topic suggestions right into the deck.
 *
 * ## Why it is a feed and not a form
 *
 * What sits on this single screen is a card, a swipe, and the two-way tone
 * switch (Fun / Real) in the bottom thumb strip.
 *
 * ## The deck
 *
 * Cards already dealt are KEPT, so going back is instant and needs no request.
 * That is what makes the gesture feel like a feed rather than a re-roll: swiping
 * down returns the card you just had, and ambient AI-suggested cards join the
 * exact same deck so swiping up walks through them before resuming the notebook.
 */

import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import {
  getListenStatus,
  getPick,
  suggestFromAudio,
  type PickQuery,
} from "../lib/api";
import {
  acquireMicrophoneStream,
  blobToBase64,
  createSpeechMonitor,
  queryMicrophonePermission,
  recordAudioWindow,
  stopMediaStream,
  watchMicrophonePermission,
} from "../lib/audio";
import {
  blendAmbientSuggestions,
  createAmbientController,
  DEFAULT_MANUAL_READ_GRACE_MS,
  MAX_DECK_HISTORY,
  type AmbientConfig,
  type AmbientController,
  type DeckState,
} from "../lib/ambient";
import type { ListenSuggestResponse, Tone, TopicCard as Card } from "../lib/types";
import "./Pick.css";

declare global {
  interface Window {
    __CHATBOOK_LISTEN_CONFIG__?: Partial<AmbientConfig>;
  }
}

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
/** Subtle dissolve for seamless background ambient updates. */
const AMBIENT_ENTER_PX = 8;
const AMBIENT_ENTER_MS = 320;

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

export default function Pick() {
  const [deck, setDeck] = useState<DeckState>({
    cards: [],
    at: -1,
    furthestAt: -1,
  });
  const [tone, setTone] = useState<Tone | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [micDenied, setMicDenied] = useState(false);
  // The swipe hint retires itself the first time you move through the deck by
  // any means. A permanent instruction is chrome; one that leaves once it has
  // been understood is a hint.
  const [moved, setMoved] = useState(false);

  const toneRef = useRef<Tone | null>(null);
  toneRef.current = tone;
  const deckRef = useRef<DeckState>(deck);
  deckRef.current = deck;
  const waitingRef = useRef(false);
  waitingRef.current = waiting;

  const controllerRef = useRef<AmbientController | null>(null);
  const lastManualNavAt = useRef(0);
  const ambientTransition = useRef(false);
  const bufferedAmbient = useRef<ListenSuggestResponse | null>(null);
  const dealSeqRef = useRef(0);

  // The sitting's memory, in a ref rather than state: it is read when a draw is
  // requested and never rendered, so putting it in state would re-render the
  // page for a value nothing on screen depends on.
  const seen = useRef<string[]>([]);

  const view = deck.at >= 0 ? deck.cards[deck.at] : null;
  const isAiView = Boolean(view?.card?.ref.startsWith("ai:"));

  const manualReadGraceMs =
    typeof window !== "undefined"
      ? (window.__CHATBOOK_LISTEN_CONFIG__?.manualReadGraceMs ??
        DEFAULT_MANUAL_READ_GRACE_MS)
      : DEFAULT_MANUAL_READ_GRACE_MS;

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

  /** Subtle in-place dissolve when an ambient suggestion quietly replaces an idle card. */
  const enterAmbient = useCallback(() => {
    if (reducedMotion()) {
      place(0, 1, 0);
      return;
    }
    place(AMBIENT_ENTER_PX, 0.25, 0);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => place(0, 1, AMBIENT_ENTER_MS))
    );
  }, [place]);

  /**
   * Where the deck is on screen, and what it is doing.
   *
   * `shownKey` tracks the visible card identity (`card.ref`) so neither
   * `MAX_DECK_HISTORY` trimming nor liking a card in place re-triggers an
   * enter motion on an unchanged card.
   */
  const shownKey = useRef("");
  const pending = useRef<1 | -1 | null>(null);
  const busy = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const touch = useRef<{
    x: number;
    y: number;
    dy: number;
    axis: "x" | "y" | null;
  } | null>(null);

  const applyAmbientBatch = useCallback(
    (result: ListenSuggestResponse) => {
      if (result.quiet || result.cards.length === 0) return;

      if (touch.current !== null || busy.current || waitingRef.current) {
        bufferedAmbient.current = result;
        return;
      }

      const current = deckRef.current;
      const currentPool = current.at >= 0 ? (current.cards[current.at]?.pool ?? 0) : 0;
      const inManualReadGrace =
        lastManualNavAt.current > 0 &&
        Date.now() - lastManualNavAt.current < manualReadGraceMs;

      const blended = blendAmbientSuggestions(current, result.cards, {
        tone: toneRef.current,
        poolFallback: currentPool,
        isDragging: false,
        inManualReadGrace,
        maxHistory: MAX_DECK_HISTORY,
      });

      if (blended.addedCount === 0) return;

      if (blended.advanced) {
        ambientTransition.current = true;
      }
      deckRef.current = blended.deck;
      setDeck(blended.deck);
    },
    [manualReadGraceMs]
  );

  const flushBufferedAmbient = useCallback(() => {
    const queued = bufferedAmbient.current;
    if (!queued || touch.current !== null || busy.current || waitingRef.current) {
      return;
    }
    bufferedAmbient.current = null;
    applyAmbientBatch(queued);
  }, [applyAmbientBatch]);

  /**
   * Fetch one more card and put it at the end of the deck.
   *
   * `restart` throws the deck away, which is what changing the tone does: the
   * cards behind you were drawn under a question you are no longer asking, and
   * swiping back into them would quietly contradict the button you just pressed.
   */
  const deal = useCallback(
    async (query: PickQuery, restart: boolean) => {
      const seq = (dealSeqRef.current += 1);
      waitingRef.current = true;
      setWaiting(true);
      setError(null);
      if (restart) seen.current = [];
      try {
        const next = await getPick({ ...query, exclude: seen.current });
        if (seq !== dealSeqRef.current) return;
        if (next.card) {
          seen.current = [next.card.ref, ...seen.current].slice(0, MEMORY);
          if (next.wrapped) seen.current = [next.card.ref];
        }
        setDeck((current) => {
          const base = restart ? [] : current.cards;
          const nextAt = base.length;
          const updated: DeckState = {
            cards: [...base, next],
            at: nextAt,
            furthestAt: restart ? nextAt : Math.max(current.furthestAt, nextAt),
          };
          deckRef.current = updated;
          return updated;
        });
      } catch (err) {
        if (seq !== dealSeqRef.current) return;
        setError((err as Error).message);
      } finally {
        if (seq === dealSeqRef.current) {
          waitingRef.current = false;
          setWaiting(false);
          flushBufferedAmbient();
        }
      }
    },
    [flushBufferedAmbient]
  );

  // Deal on open. This is the whole point of the page, so it happens before any
  // interaction at all.
  useEffect(() => {
    lastManualNavAt.current = 0;
    void deal({}, true);
  }, [deal]);

  // Mount continuous background ambient listening controller.
  useEffect(() => {
    const overrides = window.__CHATBOOK_LISTEN_CONFIG__ ?? {};
    const controller = createAmbientController<MediaStream>(
      {
        getStatus: (signal) => getListenStatus(signal),
        acquireStream: () => acquireMicrophoneStream(),
        stopStream: (stream) => stopMediaStream(stream),
        onStreamEnded: (stream, onEnded) => {
          const tracks = stream.getTracks();
          let unwatched = false;
          const handleEnded = () => {
            if (unwatched) return;
            onEnded();
          };
          if (tracks.some((track) => track.readyState === "ended")) {
            queueMicrotask(handleEnded);
            return () => {
              unwatched = true;
            };
          }
          for (const track of tracks) {
            track.addEventListener("ended", handleEnded);
          }
          return () => {
            unwatched = true;
            for (const track of tracks) {
              track.removeEventListener("ended", handleEnded);
            }
          };
        },
        createMonitor: (stream, options) => createSpeechMonitor(stream, options),
        recordWindow: (stream, durationMs) => recordAudioWindow(stream, durationMs),
        encodeAudio: (recorded) => {
          if (recorded.audioBase64) return Promise.resolve(recorded.audioBase64);
          if (!recorded.blob) {
            return Promise.reject(new Error("Missing recorded audio blob."));
          }
          return blobToBase64(recorded.blob);
        },
        suggest: (payload, signal) => suggestFromAudio(payload, signal),
        queryPermission: () => queryMicrophonePermission(),
        watchPermission: (onChange) => watchMicrophonePermission(onChange),
        getRecentOpeners: () =>
          deckRef.current.cards
            .map((entry) => entry.card?.topic.opener)
            .filter((opener): opener is string => Boolean(opener))
            .slice(-10),
      },
      {
        onSuggestions: (result) => applyAmbientBatch(result),
        onMicStatus: (status) => setMicDenied(status === "denied"),
      },
      {
        ...overrides,
        initialTone: toneRef.current,
        initiallyVisible: typeof document !== "undefined" ? !document.hidden : true,
      }
    );

    controllerRef.current = controller;

    const onGesture = () => controller.notifyUserGesture();
    const onVisibility = () => controller.setVisible(!document.hidden);

    document.addEventListener("pointerup", onGesture, { passive: true });
    document.addEventListener("touchend", onGesture, { passive: true });
    document.addEventListener("click", onGesture, { passive: true });
    document.addEventListener("keydown", onGesture, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);

    controller.start();

    return () => {
      document.removeEventListener("pointerup", onGesture);
      document.removeEventListener("touchend", onGesture);
      document.removeEventListener("click", onGesture);
      document.removeEventListener("keydown", onGesture);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.stop();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [applyAmbientBatch]);

  /** Forward: through the deck first, and only then to the server. */
  const forward = useCallback(() => {
    setMoved(true);
    lastManualNavAt.current = Date.now();
    // Read from `deck` rather than from a functional update: dealing is a side
    // effect, and a state updater that fires one would run it twice under
    // StrictMode — two requests, two cards, one of them thrown away unseen.
    if (deck.at < deck.cards.length - 1) {
      const nextAt = deck.at + 1;
      const updated: DeckState = {
        ...deck,
        at: nextAt,
        furthestAt: Math.max(deck.furthestAt, nextAt),
      };
      deckRef.current = updated;
      setDeck(updated);
    } else {
      void deal({ tone: tone ?? undefined }, false);
    }
  }, [deck, deal, tone]);

  const back = useCallback(() => {
    setMoved(true);
    lastManualNavAt.current = Date.now();
    setDeck((current) => {
      const nextAt = Math.max(0, current.at - 1);
      const updated: DeckState = {
        ...current,
        at: nextAt,
        furthestAt: Math.max(current.furthestAt, current.at),
      };
      deckRef.current = updated;
      return updated;
    });
  }, []);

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

  const currentKey =
    deck.at >= 0 ? (view?.card?.ref ?? `empty:${deck.at}`) : "";

  // The one place the animation and the state meet. A change of rendered card
  // identity is a card that has actually landed, so it comes in; a pending move
  // that did NOT land (the draw failed) puts the card back rather than leaving
  // the page bare.
  useEffect(() => {
    if (deck.at >= 0 && currentKey !== shownKey.current) {
      shownKey.current = currentKey;
      if (ambientTransition.current) {
        ambientTransition.current = false;
        pending.current = null;
        busy.current = false;
        enterAmbient();
      } else {
        const dir = pending.current ?? 1;
        pending.current = null;
        busy.current = false;
        enter(dir);
      }
      flushBufferedAmbient();
    } else if (pending.current !== null && !waiting) {
      pending.current = null;
      busy.current = false;
      settle();
      flushBufferedAmbient();
    }
  }, [currentKey, deck.at, waiting, enter, enterAmbient, settle, flushBufferedAmbient]);

  useEffect(() => {
    return () => {
      window.clearTimeout(timer.current);
    };
  }, []);

  // The laptop's version of the same two gestures. No exit animation: there was
  // no thumb throwing the card anywhere, so the new one simply arrives.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.target instanceof HTMLInputElement) return;
      if (busy.current || waitingRef.current) return;
      if (event.key === " " || event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        pending.current = 1;
        forward();
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        if (deckRef.current.at > 0) {
          pending.current = -1;
        }
        back();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [forward, back]);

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
    if (!start || start.axis !== "y") {
      flushBufferedAmbient();
      return;
    }

    if (start.dy <= -SWIPE_PX) {
      commit(1);
    } else if (start.dy >= SWIPE_PX && deck.at > 0) {
      commit(-1);
    } else {
      if (start.dy !== 0) settle();
      flushBufferedAmbient();
    }
  }

  /** Change the tone, keep background listening active, and start the deck again under it. */
  function chooseTone(next: Tone) {
    window.clearTimeout(timer.current);
    busy.current = false;
    pending.current = null;
    // Tapping the side you are already on clears it, which is how "either kind"
    // is reachable from two buttons without a third that says nothing.
    const chosen = tone === next ? null : next;
    toneRef.current = chosen;
    setTone(chosen);
    lastManualNavAt.current = 0;
    bufferedAmbient.current = null;
    ambientTransition.current = false;
    controllerRef.current?.notifyToneChange(chosen);
    // The deck is about to be replaced, so the card on screen is leaving whether
    // it is animated or not; this just stops it from being left mid-drag.
    settle();
    shownKey.current = "";
    void deal({ tone: chosen ?? undefined }, true);
  }

  /**
   * Write a mark back into the deck entry that holds it.
   *
   * Without this, swiping back to a card you liked would show it unliked:
   * the deck holds the card as it was dealt, and the like lives on the card.
   */
  function patchCard(ref: string, change: Partial<Card>) {
    setDeck((current) => {
      const updated: DeckState = {
        ...current,
        cards: current.cards.map((entry) =>
          entry.card && entry.card.ref === ref
            ? { ...entry, card: { ...entry.card, ...change } }
            : entry
        ),
      };
      deckRef.current = updated;
      return updated;
    });
  }

  const footerLine = isAiView
    ? "From your chat · swipe up for next idea"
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

      <div className={`pick-card${waiting ? " waiting" : ""}`}>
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
      </div>

      {footerLine ? <p className="pick-count">{footerLine}</p> : null}

      {micDenied ? (
        <p className="mic-hint" role="status">
          Mic access is off — allow it in browser settings for live updates.
        </p>
      ) : null}
    </div>
  );
}
