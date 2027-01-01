/**
 * The whole app: one topic, a Tinder left/right swipe, thumb-arc controls, and
 * an ambient ear in the background.
 *
 * Pure Presentation Layer: consumes ONLY `createChatBookStore` (`DataSnapshot`
 * + store actions) and `createAmbientController` (which pauses silently while
 * offline and forwards persona/feedback context to `/api/listen/suggest`).
 * Zero direct calls to `getPick`, `setMark`, `getCatalog`, or `fetch`.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type Touch,
  type TouchEvent,
} from "react";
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
import type { ListenSuggestResponse, Tone } from "../lib/types";
import "./Pick.css";

declare global {
  interface Window {
    __CHATBOOK_LISTEN_CONFIG__?: Partial<AmbientConfig>;
  }
}

const EDGE_GUARD_PX = 24;
const AXIS_PX = 8;
const SWIPE_COMMIT_PX = 72;
const FLICK_MIN_PX = 34;
const FLICK_MIN_VX = 0.42;
const VELOCITY_WINDOW_MS = 100;

const FLY_OUT_X = 460;
const FLY_OUT_Y = 28;
const FLY_OUT_DEG = 18;
const EXIT_MS = 210;
const SPRING_MS = 240;
const ENTER_MS = 220;
const AMBIENT_ENTER_PX = 8;
const AMBIENT_ENTER_MS = 320;

const reducedMotion = (): boolean =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const TONE_BUTTONS: { id: Tone; label: string }[] = [
  { id: "fun", label: "Fun" },
  { id: "real", label: "Real" },
];

interface DragSample {
  x: number;
  t: number;
}

interface DragState {
  source: "touch" | "mouse";
  touchId: number | null;
  pointerId: number | null;
  startX: number;
  startY: number;
  dx: number;
  axis: "x" | "y" | null;
  samples: DragSample[];
}

function computeVelocityX(
  samples: DragSample[],
  endX: number,
  endT: number
): number {
  if (samples.length === 0) return 0;
  const latest = samples[samples.length - 1]!;
  if (endT - latest.t > VELOCITY_WINDOW_MS) return 0;

  let ref: DragSample | null = null;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]!;
    const dt = endT - sample.t;
    if (dt >= 10 && dt <= VELOCITY_WINDOW_MS) {
      ref = sample;
      break;
    }
  }
  if (!ref) {
    ref = samples[0]!;
  }
  const dt = endT - ref.t;
  if (dt <= 0) return 0;
  return (endX - ref.x) / dt;
}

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

  const pickCardRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const shownKey = useRef("");
  const pending = useRef<"swipe" | "next" | "back" | "tone" | null>(null);
  const busy = useRef(false);
  const unmounted = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const springTimer = useRef<number | undefined>(undefined);
  const dragRef = useRef<DragState | null>(null);

  const setStamps = useCallback((likeAlpha: number, passAlpha: number) => {
    const el = cardRef.current;
    if (!el) return;
    el.style.setProperty("--like-alpha", String(likeAlpha));
    el.style.setProperty("--pass-alpha", String(passAlpha));
  }, []);

  const placeRest = useCallback(
    (ms: number) => {
      const el = cardRef.current;
      if (!el) return;
      el.style.transition =
        ms > 0
          ? `transform ${ms}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${ms}ms ease`
          : "none";
      el.style.transform = "";
      el.style.opacity = "1";
      setStamps(0, 0);
    },
    [setStamps]
  );

  const placeDrag = useCallback(
    (dx: number) => {
      const el = cardRef.current;
      if (!el) return;
      el.style.transition = "none";
      if (dx === 0) {
        el.style.transform = "";
        el.style.opacity = "1";
        setStamps(0, 0);
        return;
      }
      const yArc = Math.abs(dx) * 0.04;
      const deg = Math.max(-14, Math.min(14, dx * 0.045));
      el.style.transform = `translate3d(${dx}px, ${yArc}px, 0) rotate(${deg}deg)`;
      el.style.opacity = String(1 - Math.min(Math.abs(dx) / 520, 0.25));
      setStamps(
        dx > 0 ? Math.min(dx / SWIPE_COMMIT_PX, 1) : 0,
        dx < 0 ? Math.min(-dx / SWIPE_COMMIT_PX, 1) : 0
      );
    },
    [setStamps]
  );

  const enterRise = useCallback(() => {
    const el = cardRef.current;
    if (!el) return;
    if (reducedMotion()) {
      placeRest(0);
      return;
    }
    el.style.transition = "none";
    el.style.transform = "translate3d(0, 10px, 0) scale(0.95)";
    el.style.opacity = "0.35";
    setStamps(0, 0);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => placeRest(ENTER_MS))
    );
  }, [placeRest, setStamps]);

  const enterAmbient = useCallback(() => {
    const el = cardRef.current;
    if (!el) return;
    if (reducedMotion()) {
      placeRest(0);
      return;
    }
    el.style.transition = "none";
    el.style.transform = `translate3d(0, ${AMBIENT_ENTER_PX}px, 0)`;
    el.style.opacity = "0.25";
    setStamps(0, 0);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => placeRest(AMBIENT_ENTER_MS))
    );
  }, [placeRest, setStamps]);

  const applyAmbientBatch = useCallback(
    (result: ListenSuggestResponse) => {
      if (result.quiet || result.cards.length === 0) return;

      if (dragRef.current !== null || busy.current || snapshotRef.current.waiting) {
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
      dragRef.current !== null ||
      busy.current ||
      snapshotRef.current.waiting
    ) {
      return;
    }
    bufferedAmbient.current = null;
    applyAmbientBatch(queued);
  }, [applyAmbientBatch]);

  const cancelActiveDrag = useCallback(() => {
    window.clearTimeout(springTimer.current);
    springTimer.current = undefined;
    const activeDrag = dragRef.current;
    if (!activeDrag) return;
    dragRef.current = null;
    if (activeDrag.pointerId !== null) {
      try {
        if (pickCardRef.current?.hasPointerCapture?.(activeDrag.pointerId)) {
          pickCardRef.current.releasePointerCapture(activeDrag.pointerId);
        }
      } catch {
        // Ignore stale pointer capture handles.
      }
    }
    placeRest(0);
  }, [placeRest]);

  const springBack = useCallback(() => {
    const ms = reducedMotion() ? 0 : SPRING_MS;
    placeRest(ms);
    window.clearTimeout(springTimer.current);
    if (ms === 0) {
      springTimer.current = undefined;
      flushBufferedAmbient();
      return;
    }
    springTimer.current = window.setTimeout(() => {
      springTimer.current = undefined;
      if (!unmounted.current) {
        flushBufferedAmbient();
      }
    }, ms);
  }, [flushBufferedAmbient, placeRest]);

  const commitSwipe = useCallback(
    (kind: FeedbackKind) => {
      const snap = snapshotRef.current;
      const active =
        snap.deck.at >= 0 ? (snap.deck.cards[snap.deck.at]?.card ?? null) : null;
      if (!active || busy.current || snap.waiting) return;

      cancelActiveDrag();
      const isLike = kind === "like";
      setMoved(true);
      lastManualNavAt.current = Date.now();
      busy.current = true;
      pending.current = "swipe";

      const ms = reducedMotion() ? 0 : EXIT_MS;
      const el = cardRef.current;
      if (el) {
        el.style.transition =
          ms > 0
            ? `transform ${ms}ms cubic-bezier(0.22, 0.61, 0.36, 1), opacity ${ms}ms ease`
            : "none";
        el.style.transform = `translate3d(${isLike ? FLY_OUT_X : -FLY_OUT_X}px, ${FLY_OUT_Y}px, 0) rotate(${isLike ? FLY_OUT_DEG : -FLY_OUT_DEG}deg)`;
        el.style.opacity = "0";
        setStamps(isLike ? 1 : 0, isLike ? 0 : 1);
      }

      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        busy.current = false;
        store.setFeedback(active, kind);
        void Promise.resolve(store.goForward()).finally(() => {
          if (unmounted.current || timer.current !== undefined || busy.current) {
            return;
          }
          const nextSnap = store.getSnapshot();
          const nextView =
            nextSnap.deck.at >= 0 ? nextSnap.deck.cards[nextSnap.deck.at] : null;
          const nextKey =
            nextSnap.deck.at >= 0
              ? `${nextSnap.deck.at}:${nextView?.card?.ref ?? "empty"}`
              : "";
          if (
            !nextSnap.waiting &&
            pending.current === "swipe" &&
            nextKey === shownKey.current
          ) {
            pending.current = null;
            enterRise();
            flushBufferedAmbient();
          }
        });
      }, ms);
    },
    [cancelActiveDrag, enterRise, flushBufferedAmbient, setStamps, store]
  );

  const forward = useCallback(() => {
    if (busy.current || snapshotRef.current.waiting) return;
    cancelActiveDrag();
    setMoved(true);
    lastManualNavAt.current = Date.now();
    pending.current = "next";
    void Promise.resolve(store.goForward()).finally(() => {
      if (unmounted.current || timer.current !== undefined || busy.current) {
        return;
      }
      const nextSnap = store.getSnapshot();
      const nextView =
        nextSnap.deck.at >= 0 ? nextSnap.deck.cards[nextSnap.deck.at] : null;
      const nextKey =
        nextSnap.deck.at >= 0
          ? `${nextSnap.deck.at}:${nextView?.card?.ref ?? "empty"}`
          : "";
      if (
        !nextSnap.waiting &&
        pending.current === "next" &&
        nextKey === shownKey.current
      ) {
        pending.current = null;
        flushBufferedAmbient();
      }
    });
  }, [cancelActiveDrag, flushBufferedAmbient, store]);

  const back = useCallback(() => {
    if (busy.current || snapshotRef.current.deck.at <= 0) return;
    cancelActiveDrag();
    setMoved(true);
    lastManualNavAt.current = Date.now();
    pending.current = "back";
    store.goBack();
  }, [cancelActiveDrag, store]);

  const chooseTone = useCallback(
    (next: Tone) => {
      window.clearTimeout(timer.current);
      timer.current = undefined;
      cancelActiveDrag();
      busy.current = false;
      pending.current = "tone";
      const chosen = snapshotRef.current.tone === next ? null : next;
      lastManualNavAt.current = 0;
      bufferedAmbient.current = null;
      ambientTransition.current = false;
      controllerRef.current?.notifyToneChange(chosen);
      placeRest(0);
      shownKey.current = "";
      void store.setTone(chosen);
    },
    [cancelActiveDrag, placeRest, store]
  );

  const handleDragStart = useCallback(
    (
      source: "touch" | "mouse",
      clientX: number,
      clientY: number,
      touchId: number | null = null,
      pointerId: number | null = null
    ) => {
      const snap = snapshotRef.current;
      const active =
        snap.deck.at >= 0 ? (snap.deck.cards[snap.deck.at]?.card ?? null) : null;
      if (!active || busy.current || snap.waiting) return;
      if (
        source === "touch" &&
        (clientX < EDGE_GUARD_PX || clientX > window.innerWidth - EDGE_GUARD_PX)
      ) {
        return;
      }
      window.clearTimeout(springTimer.current);
      springTimer.current = undefined;
      dragRef.current = {
        source,
        touchId,
        pointerId,
        startX: clientX,
        startY: clientY,
        dx: 0,
        axis: null,
        samples: [{ x: clientX, t: performance.now() }],
      };
    },
    []
  );

  const handleDragMove = useCallback(
    (source: "touch" | "mouse", clientX: number, clientY: number) => {
      const d = dragRef.current;
      if (!d || d.source !== source) return;

      const dx = clientX - d.startX;
      const dy = clientY - d.startY;
      const t = performance.now();
      d.samples.push({ x: clientX, t });
      while (d.samples.length > 2 && t - d.samples[0]!.t > VELOCITY_WINDOW_MS) {
        d.samples.shift();
      }

      if (d.axis === null) {
        if (Math.abs(dx) < AXIS_PX && Math.abs(dy) < AXIS_PX) return;
        d.axis = Math.abs(dx) >= Math.abs(dy) * 0.8 ? "x" : "y";
      }
      if (d.axis !== "x") return;

      d.dx = dx;
      setMoved(true);
      placeDrag(dx);
    },
    [placeDrag]
  );

  const handleDragEnd = useCallback(
    (source: "touch" | "mouse", cancelled: boolean) => {
      const d = dragRef.current;
      if (!d || d.source !== source) return;
      dragRef.current = null;

      if (d.axis !== "x") {
        flushBufferedAmbient();
        return;
      }
      if (cancelled) {
        springBack();
        return;
      }

      const vx = computeVelocityX(d.samples, d.startX + d.dx, performance.now());
      if (
        d.dx >= SWIPE_COMMIT_PX ||
        (d.dx >= FLICK_MIN_PX && vx >= FLICK_MIN_VX)
      ) {
        commitSwipe("like");
      } else if (
        d.dx <= -SWIPE_COMMIT_PX ||
        (d.dx <= -FLICK_MIN_PX && vx <= -FLICK_MIN_VX)
      ) {
        commitSwipe("dislike");
      } else {
        springBack();
      }
    },
    [commitSwipe, flushBufferedAmbient, springBack]
  );

  const onTouchStart = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      if (e.touches.length > 1 || dragRef.current !== null) return;
      const pt = e.touches[0] ?? e.changedTouches[0];
      if (!pt) return;
      handleDragStart("touch", pt.clientX, pt.clientY, pt.identifier, null);
    },
    [handleDragStart]
  );

  const onTouchMove = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.source !== "touch") return;
      let pt: Touch | undefined;
      for (let i = 0; i < e.touches.length; i += 1) {
        const candidate = e.touches[i];
        if (candidate && candidate.identifier === d.touchId) {
          pt = candidate;
          break;
        }
      }
      if (!pt) return;
      handleDragMove("touch", pt.clientX, pt.clientY);
    },
    [handleDragMove]
  );

  const onTouchEnd = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.source !== "touch") return;
      let ended = false;
      for (let i = 0; i < e.changedTouches.length; i += 1) {
        if (e.changedTouches[i]?.identifier === d.touchId) {
          ended = true;
          break;
        }
      }
      if (!ended) return;
      handleDragEnd("touch", false);
    },
    [handleDragEnd]
  );

  const onTouchCancel = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.source !== "touch") return;
      let ended = false;
      for (let i = 0; i < e.changedTouches.length; i += 1) {
        if (e.changedTouches[i]?.identifier === d.touchId) {
          ended = true;
          break;
        }
      }
      if (!ended) return;
      handleDragEnd("touch", true);
    },
    [handleDragEnd]
  );

  const onPointerDown = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      if (e.target instanceof HTMLElement && e.target.closest("button")) return;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without active pointerId capture support.
      }
      handleDragStart("mouse", e.clientX, e.clientY, null, e.pointerId);
    },
    [handleDragStart]
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "mouse") return;
      handleDragMove("mouse", e.clientX, e.clientY);
    },
    [handleDragMove]
  );

  const onPointerUp = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "mouse") return;
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      handleDragEnd("mouse", false);
    },
    [handleDragEnd]
  );

  const onPointerCancel = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "mouse") return;
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      handleDragEnd("mouse", true);
    },
    [handleDragEnd]
  );

  const onLostPointerCapture = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "mouse") return;
      handleDragEnd("mouse", true);
    },
    [handleDragEnd]
  );

  // Subscribe to Data Layer store and hydrate catalog / offline queue.
  useEffect(() => {
    unmounted.current = false;
    lastManualNavAt.current = 0;
    const unsubscribe = store.subscribe(() => {
      setSnapshot(store.getSnapshot());
    });
    void store.init();
    return () => {
      unmounted.current = true;
      window.clearTimeout(timer.current);
      timer.current = undefined;
      window.clearTimeout(springTimer.current);
      springTimer.current = undefined;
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

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable) ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (
        busy.current ||
        snapshotRef.current.waiting ||
        dragRef.current !== null
      ) {
        return;
      }

      if (event.key === "ArrowRight") {
        event.preventDefault();
        commitSwipe("like");
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        commitSwipe("dislike");
      } else if (event.key === "ArrowUp" || event.key === "Backspace") {
        event.preventDefault();
        if (snapshotRef.current.deck.at > 0) {
          back();
        }
      } else if (event.key === "ArrowDown" || event.key === " ") {
        if (
          event.key === " " &&
          target instanceof Element &&
          target.closest("button, a, [role='button']") !== null
        ) {
          return;
        }
        event.preventDefault();
        forward();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [back, commitSwipe, forward]);

  const currentKey =
    deck.at >= 0 ? `${deck.at}:${view?.card?.ref ?? "empty"}` : "";

  useEffect(() => {
    if (deck.at >= 0 && currentKey !== shownKey.current) {
      shownKey.current = currentKey;
      const wasAmbient = ambientTransition.current;
      const p = pending.current;
      ambientTransition.current = false;
      pending.current = null;
      busy.current = false;
      if (wasAmbient) {
        enterAmbient();
      } else if (p !== null) {
        enterRise();
      } else {
        placeRest(0);
      }
      flushBufferedAmbient();
    } else if (pending.current !== null && !waiting && !busy.current) {
      pending.current = null;
      placeRest(SPRING_MS);
      flushBufferedAmbient();
    }
  }, [
    currentKey,
    deck.at,
    enterAmbient,
    enterRise,
    flushBufferedAmbient,
    placeRest,
    waiting,
  ]);

  const baseFooter = isAiView
    ? "From your chat · swipe right or left"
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
    <div className="wrap pick">
      <PageHeader sub="something to talk about" />

      {showError ? <div className="err">{error}</div> : null}

      <div
        ref={pickCardRef}
        className={`pick-card${showWaiting ? " waiting" : ""}${view?.card ? " has-card" : ""}`}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchCancel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onLostPointerCapture={onLostPointerCapture}
      >
        <div className="deal" ref={cardRef}>
          {view?.card ? (
            <TopicCard card={view.card} key={view.card.ref} />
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
          <span className="by-touch">← pass · swipe · like →</span>
          <span className="by-pointer">← pass · → like · ↑ back</span>
        </div>
      ) : null}

      <div className="card-actions" role="group" aria-label="Card actions">
        <button
          type="button"
          className="action-btn back"
          aria-label="Previous topic"
          disabled={deck.at <= 0 || !view?.card}
          onClick={back}
        >
          <span aria-hidden="true">↩</span>
        </button>
        <button
          type="button"
          className={`action-btn pass${view?.card?.disliked ? " on" : ""}`}
          aria-label="Pass on this topic"
          aria-pressed={Boolean(view?.card?.disliked)}
          disabled={!view?.card}
          onClick={() => commitSwipe("dislike")}
        >
          <span aria-hidden="true">👎</span>
        </button>
        <button
          type="button"
          className={`action-btn like${view?.card?.liked ? " on" : ""}`}
          aria-label="Like this topic"
          aria-pressed={Boolean(view?.card?.liked)}
          disabled={!view?.card}
          onClick={() => commitSwipe("like")}
        >
          <span aria-hidden="true">👍</span>
        </button>
      </div>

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
