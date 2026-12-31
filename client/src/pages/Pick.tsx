/**
 * The whole app: one topic, a thumb, and an ambient ear in the background.
 *
 * Pure Presentation Layer: consumes ONLY `createChatBookStore` (`DataSnapshot`
 * + store actions) and `createAmbientController` (which pauses silently while
 * offline and forwards persona/feedback context to `/api/listen/suggest`).
 * Zero direct calls to `getPick`, `setMark`, `getCatalog`, or `fetch`.
 */

import { useCallback, useEffect, useRef, useState, type TouchEvent } from "react";
import { PageHeader } from "../lib/PageHeader";
import TopicCard from "../components/TopicCard";
import { createChatBookStore } from "../data/store";
import type { ChatBookStore, DataSnapshot, FeedbackKind } from "../data/types";
import {
  createAmbientController,
  createBrowserAmbientDeps,
  DEFAULT_MANUAL_READ_GRACE_MS,
  MAX_DECK_HISTORY,
  type AmbientConfig,
  type AmbientController,
} from "../lib/ambient";
import type { ListenSuggestResponse, Tone, TopicCard as Card } from "../lib/types";
import "./Pick.css";

declare global {
  interface Window {
    __CHATBOOK_LISTEN_CONFIG__?: Partial<AmbientConfig>;
  }
}

const SWIPE_PX = 48;
const AXIS_PX = 8;
const RUBBER = 0.28;

const EXIT_MS = 170;
const ENTER_MS = 240;
const SPRING_MS = 220;
const ENTER_PX = 90;
const AMBIENT_ENTER_PX = 8;
const AMBIENT_ENTER_MS = 320;

const reducedMotion = (): boolean =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const TONE_BUTTONS: { id: Tone; label: string }[] = [
  { id: "fun", label: "Fun" },
  { id: "real", label: "Real" },
];

export default function Pick() {
  const storeRef = useRef<ChatBookStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = createChatBookStore();
  }
  const store = storeRef.current;

  const [snapshot, setSnapshot] = useState<DataSnapshot>(() => store.getSnapshot());
  const [micDenied, setMicDenied] = useState(false);
  const [moved, setMoved] = useState(false);

  const snapshotRef = useRef<DataSnapshot>(snapshot);
  snapshotRef.current = snapshot;

  const controllerRef = useRef<AmbientController | null>(null);
  const lastManualNavAt = useRef(0);
  const ambientTransition = useRef(false);
  const bufferedAmbient = useRef<ListenSuggestResponse | null>(null);

  const { deck, tone, online, waiting, error, persona } = snapshot;
  const view = deck.at >= 0 ? deck.cards[deck.at] : null;
  const isAiView = Boolean(view?.card?.ref.startsWith("ai:"));

  const manualReadGraceMs =
    typeof window !== "undefined"
      ? (window.__CHATBOOK_LISTEN_CONFIG__?.manualReadGraceMs ??
        DEFAULT_MANUAL_READ_GRACE_MS)
      : DEFAULT_MANUAL_READ_GRACE_MS;

  const cardRef = useRef<HTMLDivElement>(null);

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

  const fade = (y: number): number => 1 - Math.min(Math.abs(y) / 420, 0.45);

  const settle = useCallback(() => place(0, 1, SPRING_MS), [place]);

  const enter = useCallback(
    (dir: 1 | -1) => {
      if (reducedMotion()) {
        place(0, 1, 0);
        return;
      }
      place(dir === 1 ? ENTER_PX : -ENTER_PX, 0, 0);
      requestAnimationFrame(() => requestAnimationFrame(() => place(0, 1, ENTER_MS)));
    },
    [place]
  );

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

      if (touch.current !== null || busy.current || snapshotRef.current.waiting) {
        bufferedAmbient.current = result;
        return;
      }

      const inManualReadGrace =
        lastManualNavAt.current > 0 &&
        Date.now() - lastManualNavAt.current < manualReadGraceMs;

      const blended = store.ingestAmbientSuggestions(result, {
        isDragging: false,
        inManualReadGrace,
        maxHistory: MAX_DECK_HISTORY,
      });

      if (blended.addedCount === 0) return;
      if (blended.advanced) {
        ambientTransition.current = true;
      }
    },
    [manualReadGraceMs, store]
  );

  const flushBufferedAmbient = useCallback(() => {
    const queued = bufferedAmbient.current;
    if (
      !queued ||
      touch.current !== null ||
      busy.current ||
      snapshotRef.current.waiting
    ) {
      return;
    }
    bufferedAmbient.current = null;
    applyAmbientBatch(queued);
  }, [applyAmbientBatch]);

  // Subscribe to Data Layer store and hydrate catalog / offline queue.
  useEffect(() => {
    lastManualNavAt.current = 0;
    const unsubscribe = store.subscribe(() => {
      setSnapshot(store.getSnapshot());
    });
    void store.init();
    return () => {
      unsubscribe();
      store.destroy();
    };
  }, [store]);

  // Mount continuous background ambient listening controller.
  useEffect(() => {
    const overrides = window.__CHATBOOK_LISTEN_CONFIG__ ?? {};
    const controller = createAmbientController<MediaStream>(
      createBrowserAmbientDeps({
        isOnline: () => store.getSnapshot().online,
        getAiContext: () => store.getAiContext(),
      }),
      {
        onSuggestions: (result) => applyAmbientBatch(result),
        onMicStatus: (status) => setMicDenied(status === "denied"),
      },
      {
        ...overrides,
        initialTone: snapshotRef.current.tone,
        initiallyVisible: typeof document !== "undefined" ? !document.hidden : true,
        initiallyOnline: store.getSnapshot().online,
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
  }, [applyAmbientBatch, store]);

  useEffect(() => {
    controllerRef.current?.setOnline(online);
  }, [online]);

  const forward = useCallback(() => {
    setMoved(true);
    lastManualNavAt.current = Date.now();
    void store.goForward();
  }, [store]);

  const back = useCallback(() => {
    setMoved(true);
    lastManualNavAt.current = Date.now();
    store.goBack();
  }, [store]);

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

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.target instanceof HTMLInputElement) return;
      if (busy.current || snapshotRef.current.waiting) return;
      if (event.key === " " || event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        pending.current = 1;
        forward();
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        if (snapshotRef.current.deck.at > 0) {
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

    const offset = dy > 0 && deck.at <= 0 ? dy * RUBBER : dy;
    start.dy = offset;
    place(offset, fade(offset), 0);
  }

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

  function chooseTone(next: Tone) {
    window.clearTimeout(timer.current);
    busy.current = false;
    pending.current = null;
    const chosen = tone === next ? null : next;
    lastManualNavAt.current = 0;
    bufferedAmbient.current = null;
    ambientTransition.current = false;
    controllerRef.current?.notifyToneChange(chosen);
    settle();
    shownKey.current = "";
    void store.setTone(chosen);
  }

  const handleFeedback = useCallback(
    (card: Card, kind: FeedbackKind) => {
      const res = store.submitFeedback(card, kind);
      if (res.shouldAdvance) {
        if (busy.current) {
          window.clearTimeout(timer.current);
          busy.current = false;
          pending.current = null;
        }
        commit(1);
      }
    },
    [store, commit]
  );

  const baseFooter = isAiView
    ? "From your chat · swipe up for next idea"
    : view
      ? `${view.pool} to choose from`
      : null;
  const footerLine = baseFooter
    ? online
      ? baseFooter
      : `${baseFooter} · Offline`
    : !online
      ? "Offline"
      : null;

  const showPersonaBar =
    Boolean(persona.summary) && persona.totalLikes + persona.totalDislikes >= 2;
  const showError = online && Boolean(error) && !view?.card;
  const showWaiting = waiting && !view?.card;

  return (
    <div
      className="wrap pick"
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <PageHeader sub="something to talk about" />

      {showError ? <div className="err">{error}</div> : null}

      <div className={`pick-card${showWaiting ? " waiting" : ""}`}>
        <div className="deal" ref={cardRef}>
          {view?.card ? (
            <TopicCard
              card={view.card}
              key={view.card.ref}
              onFeedback={handleFeedback}
            />
          ) : view && !showWaiting ? (
            <div className="empty">
              Nothing to deal here.
              <br />
              {tone ? (
                <>
                  Try{" "}
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => chooseTone(tone)}
                  >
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

      {view?.card && !moved ? (
        <div className="swipe-hint" aria-hidden="true">
          <span className="by-touch">swipe up for the next one · down to go back</span>
          <span className="by-pointer">↓ or space for the next one · ↑ to go back</span>
        </div>
      ) : null}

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

      {showPersonaBar ? (
        <p className="persona-bar">
          <span className="persona-label">Style: {persona.summary}</span>
          <button
            type="button"
            className="persona-reset"
            aria-label="Reset style profile"
            onClick={() => store.resetPersona()}
          >
            Reset
          </button>
        </p>
      ) : null}

      {micDenied ? (
        <p className="mic-hint" role="status">
          Mic access is off — allow it in browser settings for live updates.
        </p>
      ) : null}
    </div>
  );
}
