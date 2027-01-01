/**
 * The whole app: a full-screen movable sheet of warm writing paper with pure
 * 1:1 vertical paper-shift-up physics, tactile next-sheet paper reveal
 * underneath during upward shift, and silent background updates (offline cache,
 * poor-net auto-reconnect, implicit visible-dwell + live room-audio engagement
 * steering, persona inference, and continuous ambient listening).
 *
 * Pure Presentation Layer: consumes ONLY `createChatBookStore` (`DataSnapshot`
 * + store actions) and `createAmbientController` (which pauses silently while
 * offline/degraded and forwards persona/dwell context to `/api/listen/suggest`).
 * Zero direct calls to `getPick`, `setMark`, `getCatalog`, or `fetch`, and
 * zero explicit like/unlike actions.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type Touch,
  type TouchEvent,
} from "react";
import TopicCard from "../components/TopicCard";
import {
  createChatBookStore,
  type CreateChatBookStoreDeps,
} from "../data/store";
import type { ChatBookStore, DataSnapshot } from "../data/types";
import {
  createAmbientController,
  createBrowserAmbientDeps,
  MAX_DECK_HISTORY,
  type AmbientConfig,
  type AmbientController,
} from "../lib/ambient";
import type { ListenSuggestResponse } from "../lib/types";
import "./Pick.css";

declare global {
  interface Window {
    __CHATBOOK_LISTEN_CONFIG__?: Partial<AmbientConfig>;
    __CHATBOOK_STORE_CONFIG__?: Partial<CreateChatBookStoreDeps>;
  }
}

const EDGE_GUARD_PX = 24;
const AXIS_PX = 8;
const SHIFT_COMMIT_PX = 68;
const FLICK_MIN_PX = 30;
const FLICK_MIN_VY = 0.38;
const REVERSE_CANCEL_VY = 0.25;
const VELOCITY_WINDOW_MS = 100;

const EXIT_MS = 230;
const SPRING_MS = 240;
const ENTER_MS = 180;

const reducedMotion = (): boolean =>
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const isDirectPointer = (pointerType: string): boolean =>
  pointerType === "mouse" || pointerType === "pen";

interface DragSample {
  y: number;
  t: number;
}

interface DragState {
  source: "touch" | "mouse";
  touchId: number | null;
  pointerId: number | null;
  startX: number;
  startY: number;
  lastY: number;
  dy: number;
  axis: "x" | "y" | null;
  mode: "paper" | "scroll" | null;
  samples: DragSample[];
}

function computeVelocityY(
  samples: DragSample[],
  endY: number,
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
  return (endY - ref.y) / dt;
}

export default function Pick() {
  const storeRef = useRef<ChatBookStore | null>(null);
  if (!storeRef.current) {
    const storeOverrides =
      typeof window !== "undefined" ? window.__CHATBOOK_STORE_CONFIG__ : undefined;
    storeRef.current = createChatBookStore(storeOverrides);
  }
  const store = storeRef.current;

  const [snapshot, setSnapshot] = useState<DataSnapshot>(() => store.getSnapshot());

  const snapshotRef = useRef<DataSnapshot>(snapshot);
  snapshotRef.current = snapshot;

  const controllerRef = useRef<AmbientController | null>(null);
  const bufferedAmbient = useRef<ListenSuggestResponse | null>(null);

  const { deck, peekCard, online, waiting } = snapshot;
  const view = deck.at >= 0 ? deck.cards[deck.at] : null;

  const pickCardRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const underlayRef = useRef<HTMLDivElement>(null);
  const promotedUnderlayRef = useRef<string | null>(null);
  const shownKey = useRef("");
  const pending = useRef<"shift" | "back" | null>(null);
  const busy = useRef(false);
  const unmounted = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const springTimer = useRef<number | undefined>(undefined);
  const enterRaf1 = useRef<number | undefined>(undefined);
  const enterRaf2 = useRef<number | undefined>(undefined);
  const dragRef = useRef<DragState | null>(null);

  const cancelEnterRise = useCallback(() => {
    if (enterRaf1.current !== undefined) {
      window.cancelAnimationFrame(enterRaf1.current);
      enterRaf1.current = undefined;
    }
    if (enterRaf2.current !== undefined) {
      window.cancelAnimationFrame(enterRaf2.current);
      enterRaf2.current = undefined;
    }
  }, []);

  const hideUnderlay = useCallback(() => {
    const under = underlayRef.current;
    if (under) {
      under.style.transition = "none";
      under.style.visibility = "hidden";
      under.style.opacity = "0";
      under.style.transform = "";
    }
    store.setInteractionLocked(false);
  }, [store]);

  const revealUnderlayProgress = useCallback(
    (progress: number, settleMs = 0) => {
      const under = underlayRef.current;
      if (!under || !snapshotRef.current.peekCard) return;
      store.setInteractionLocked(true);
      const p = Math.max(0, Math.min(1, progress));
      const scale = 0.988 + 0.012 * p;
      const liftY = (1 - p) * 6;
      const opacity = 0.94 + 0.06 * p;
      under.style.visibility = "visible";
      under.style.transition =
        settleMs > 0
          ? `transform ${settleMs}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${settleMs}ms ease`
          : "none";
      under.style.transform =
        p >= 1 ? "" : `translate3d(0, ${liftY}px, 0) scale(${scale})`;
      under.style.opacity = String(opacity);
    },
    [store]
  );

  const setEdgeAlpha = useCallback((edgeAlpha: number) => {
    const el = cardRef.current;
    if (!el) return;
    el.style.setProperty(
      "--edge-alpha",
      String(Math.max(0, Math.min(1, edgeAlpha)))
    );
  }, []);

  const placeRest = useCallback(
    (ms: number) => {
      cancelEnterRise();
      const el = cardRef.current;
      if (!el) return;
      el.style.transition =
        ms > 0
          ? `transform ${ms}ms cubic-bezier(0.22, 1, 0.36, 1), opacity ${ms}ms ease`
          : "none";
      el.style.transform = "";
      el.style.opacity = "1";
      setEdgeAlpha(0);
      if (ms === 0) {
        hideUnderlay();
      }
    },
    [cancelEnterRise, hideUnderlay, setEdgeAlpha]
  );

  const placeDrag = useCallback(
    (dy: number) => {
      cancelEnterRise();
      const el = cardRef.current;
      if (!el) return;
      el.style.transition = "none";
      if (dy === 0) {
        el.style.transform = "";
        el.style.opacity = "1";
        setEdgeAlpha(0);
        hideUnderlay();
        return;
      }
      if (dy < 0) {
        const progress = Math.min(Math.abs(dy) / SHIFT_COMMIT_PX, 1);
        el.style.transform = `translate3d(0, ${dy}px, 0)`;
        el.style.opacity = "1";
        setEdgeAlpha(Math.min(1, Math.abs(dy) / 28));
        revealUnderlayProgress(progress, 0);
        return;
      }

      // Downward drag (`dy > 0`): soft follow when previous sheet exists, subtle elastic
      // resistance at the start of the deck, zero rotation, underlay strictly hidden.
      const canGoBack = snapshotRef.current.deck.at > 0;
      const offset = canGoBack ? dy * 0.65 : Math.min(36, dy * 0.18);
      const under = underlayRef.current;
      if (under) {
        under.style.transition = "none";
        under.style.visibility = "hidden";
        under.style.opacity = "0";
        under.style.transform = "";
      }
      store.setInteractionLocked(true);
      el.style.transform = `translate3d(0, ${offset}px, 0)`;
      el.style.opacity = "1";
      setEdgeAlpha(0);
    },
    [cancelEnterRise, hideUnderlay, revealUnderlayProgress, setEdgeAlpha, store]
  );

  const enterRise = useCallback(() => {
    cancelEnterRise();
    const el = cardRef.current;
    if (!el) return;
    hideUnderlay();
    if (reducedMotion()) {
      placeRest(0);
      return;
    }
    el.style.transition = "none";
    el.style.transform = "translate3d(0, 10px, 0) scale(0.988)";
    el.style.opacity = "0.94";
    setEdgeAlpha(0);
    enterRaf1.current = window.requestAnimationFrame(() => {
      enterRaf1.current = undefined;
      if (unmounted.current || dragRef.current !== null || busy.current) return;
      enterRaf2.current = window.requestAnimationFrame(() => {
        enterRaf2.current = undefined;
        if (unmounted.current || dragRef.current !== null || busy.current) return;
        placeRest(ENTER_MS);
      });
    });
  }, [cancelEnterRise, hideUnderlay, placeRest, setEdgeAlpha]);

  const applyAmbientBatch = useCallback(
    (result: ListenSuggestResponse) => {
      if (result.quiet || result.cards.length === 0) return;

      if (
        dragRef.current !== null ||
        busy.current ||
        springTimer.current !== undefined ||
        snapshotRef.current.waiting
      ) {
        bufferedAmbient.current = result;
        return;
      }

      store.ingestAmbientSuggestions(result, {
        isDragging: false,
        maxHistory: MAX_DECK_HISTORY,
      });
    },
    [store]
  );

  const flushBufferedAmbient = useCallback(() => {
    const queued = bufferedAmbient.current;
    if (
      !queued ||
      dragRef.current !== null ||
      busy.current ||
      springTimer.current !== undefined ||
      snapshotRef.current.waiting
    ) {
      return;
    }
    bufferedAmbient.current = null;
    applyAmbientBatch(queued);
  }, [applyAmbientBatch]);

  const cancelActiveDrag = useCallback(() => {
    const hadSpring = springTimer.current !== undefined;
    window.clearTimeout(springTimer.current);
    springTimer.current = undefined;
    cancelEnterRise();
    const activeDrag = dragRef.current;
    if (!activeDrag && !hadSpring) return;
    if (activeDrag) {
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
    }
    placeRest(0);
  }, [cancelEnterRise, placeRest]);

  const springBack = useCallback(() => {
    const ms = reducedMotion() ? 0 : SPRING_MS;
    placeRest(ms);
    window.clearTimeout(springTimer.current);
    if (ms === 0) {
      springTimer.current = undefined;
      hideUnderlay();
      flushBufferedAmbient();
      return;
    }
    springTimer.current = window.setTimeout(() => {
      springTimer.current = undefined;
      if (!unmounted.current) {
        hideUnderlay();
        flushBufferedAmbient();
      }
    }, ms);
  }, [flushBufferedAmbient, hideUnderlay, placeRest]);

  const commitShiftUp = useCallback(() => {
    const snap = snapshotRef.current;
    const active =
      snap.deck.at >= 0 ? (snap.deck.cards[snap.deck.at]?.card ?? null) : null;
    if (!active || busy.current || snap.waiting) return;

    cancelActiveDrag();
    store.setInteractionLocked(true);
    busy.current = true;
    pending.current = "shift";
    promotedUnderlayRef.current = snap.peekCard?.ref ?? null;

    const ms = reducedMotion() ? 0 : EXIT_MS;
    revealUnderlayProgress(1, ms);
    const el = cardRef.current;
    const exitY = -(window.innerHeight + 80);
    if (el) {
      el.style.transition =
        ms > 0
          ? `transform ${ms}ms cubic-bezier(0.22, 0.61, 0.36, 1)`
          : "none";
      el.style.transform = `translate3d(0, ${exitY}px, 0)`;
      el.style.opacity = "1";
      setEdgeAlpha(1);
    }

    const runAdvance = () => {
      timer.current = undefined;
      void Promise.resolve(store.goForward()).finally(() => {
        if (unmounted.current || timer.current !== undefined) {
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
          pending.current === "shift" &&
          nextKey === shownKey.current
        ) {
          busy.current = false;
          pending.current = null;
          if (
            promotedUnderlayRef.current &&
            nextView?.card?.ref === promotedUnderlayRef.current
          ) {
            promotedUnderlayRef.current = null;
            placeRest(0);
          } else {
            promotedUnderlayRef.current = null;
            enterRise();
          }
          flushBufferedAmbient();
        }
      });
    };

    window.clearTimeout(timer.current);
    if (ms === 0) {
      runAdvance();
      return;
    }
    timer.current = window.setTimeout(runAdvance, ms);
  }, [
    cancelActiveDrag,
    enterRise,
    flushBufferedAmbient,
    placeRest,
    revealUnderlayProgress,
    setEdgeAlpha,
    store,
  ]);

  const back = useCallback(() => {
    if (busy.current || snapshotRef.current.deck.at <= 0) return;
    cancelActiveDrag();
    promotedUnderlayRef.current = null;
    pending.current = "back";
    store.goBack();
  }, [cancelActiveDrag, store]);

  const getOverflowingTopicEl = useCallback((): HTMLElement | null => {
    const topic = cardRef.current?.querySelector<HTMLElement>(".topic") ?? null;
    if (!topic) return null;
    return topic.scrollHeight > topic.clientHeight + 1 ? topic : null;
  }, []);

  const handleDragStart = useCallback(
    (
      source: "touch" | "mouse",
      clientX: number,
      clientY: number,
      touchId: number | null = null,
      pointerId: number | null = null
    ) => {
      if (dragRef.current !== null) return;
      const snap = snapshotRef.current;
      const active =
        snap.deck.at >= 0 ? (snap.deck.cards[snap.deck.at]?.card ?? null) : null;
      if (!active) {
        if (!snap.waiting && snap.error) {
          void store.init();
        }
        return;
      }
      if (busy.current || snap.waiting) return;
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
        lastY: clientY,
        dy: 0,
        axis: null,
        mode: null,
        samples: [{ y: clientY, t: performance.now() }],
      };
    },
    [store]
  );

  const handleDragMove = useCallback(
    (source: "touch" | "mouse", clientX: number, clientY: number) => {
      const d = dragRef.current;
      if (!d || d.source !== source) return;

      const dx = clientX - d.startX;
      const dy = clientY - d.startY;
      const t = performance.now();
      d.samples.push({ y: clientY, t });
      while (d.samples.length > 2 && t - d.samples[0]!.t > VELOCITY_WINDOW_MS) {
        d.samples.shift();
      }

      if (d.axis === null) {
        if (Math.abs(dx) < AXIS_PX && Math.abs(dy) < AXIS_PX) return;
        d.axis = Math.abs(dy) > Math.abs(dx) ? "y" : "x";
        if (d.axis === "y") {
          const topicEl = source === "touch" ? getOverflowingTopicEl() : null;
          if (topicEl) {
            const maxScroll = Math.max(
              0,
              topicEl.scrollHeight - topicEl.clientHeight
            );
            const atTop = topicEl.scrollTop <= 1;
            const atBottom = topicEl.scrollTop >= maxScroll - 1;
            const shouldScroll = (dy < 0 && !atBottom) || (dy > 0 && !atTop);
            d.mode = shouldScroll ? "scroll" : "paper";
          } else {
            d.mode = "paper";
          }
          if (d.mode === "paper") {
            store.setInteractionLocked(true);
          }
        }
      }

      const stepY = clientY - d.lastY;
      d.lastY = clientY;
      if (d.axis !== "y") return;

      if (d.mode === "scroll") {
        const topicEl = getOverflowingTopicEl();
        if (topicEl && stepY !== 0) {
          const maxScroll = Math.max(
            0,
            topicEl.scrollHeight - topicEl.clientHeight
          );
          topicEl.scrollTop = Math.max(
            0,
            Math.min(maxScroll, topicEl.scrollTop - stepY)
          );
        }
        return;
      }

      d.dy = dy;
      placeDrag(dy);
    },
    [getOverflowingTopicEl, placeDrag, store]
  );

  const handleDragEnd = useCallback(
    (source: "touch" | "mouse", cancelled: boolean) => {
      const d = dragRef.current;
      if (!d || d.source !== source) return;
      dragRef.current = null;

      if (d.axis !== "y" || d.mode === "scroll") {
        hideUnderlay();
        flushBufferedAmbient();
        return;
      }
      if (cancelled) {
        springBack();
        return;
      }

      const vy = computeVelocityY(d.samples, d.startY + d.dy, performance.now());
      const canGoBack = snapshotRef.current.deck.at > 0;
      if (
        (d.dy <= -SHIFT_COMMIT_PX && vy < REVERSE_CANCEL_VY) ||
        (d.dy <= -FLICK_MIN_PX && vy <= -FLICK_MIN_VY)
      ) {
        commitShiftUp();
      } else if (
        canGoBack &&
        ((d.dy >= SHIFT_COMMIT_PX && vy > -REVERSE_CANCEL_VY) ||
          (d.dy >= FLICK_MIN_PX && vy >= FLICK_MIN_VY))
      ) {
        back();
      } else {
        springBack();
      }
    },
    [back, commitShiftUp, flushBufferedAmbient, hideUnderlay, springBack]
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
      if (!isDirectPointer(e.pointerType) || e.button !== 0) return;
      if (dragRef.current !== null || busy.current || snapshotRef.current.waiting) {
        return;
      }
      const snap = snapshotRef.current;
      const active =
        snap.deck.at >= 0 ? (snap.deck.cards[snap.deck.at]?.card ?? null) : null;
      if (!active) {
        if (!snap.waiting && snap.error) {
          void store.init();
        }
        return;
      }
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore synthetic events without active pointerId capture support.
      }
      handleDragStart("mouse", e.clientX, e.clientY, null, e.pointerId);
    },
    [handleDragStart, store]
  );

  const onPointerMove = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!isDirectPointer(e.pointerType)) return;
      handleDragMove("mouse", e.clientX, e.clientY);
    },
    [handleDragMove]
  );

  const onPointerUp = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!isDirectPointer(e.pointerType)) return;
      handleDragEnd("mouse", false);
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore already-released capture handles.
      }
    },
    [handleDragEnd]
  );

  const onPointerCancel = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!isDirectPointer(e.pointerType)) return;
      handleDragEnd("mouse", true);
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore already-released capture handles.
      }
    },
    [handleDragEnd]
  );

  const onLostPointerCapture = useCallback(
    (e: PointerEvent<HTMLDivElement>) => {
      if (!isDirectPointer(e.pointerType)) return;
      handleDragEnd("mouse", true);
    },
    [handleDragEnd]
  );

  // Subscribe to Data Layer store and hydrate catalog / offline queue.
  useEffect(() => {
    unmounted.current = false;
    const unsubscribe = store.subscribe(() => {
      const next = store.getSnapshot();
      snapshotRef.current = next;
      setSnapshot(next);
    });
    void store.init();
    return () => {
      unmounted.current = true;
      window.clearTimeout(timer.current);
      timer.current = undefined;
      window.clearTimeout(springTimer.current);
      springTimer.current = undefined;
      cancelEnterRise();
      store.setInteractionLocked(false);
      unsubscribe();
      store.destroy();
    };
  }, [cancelEnterRise, store]);

  // Mount continuous background ambient listening controller, unified with store connectivity & dwell steering.
  useEffect(() => {
    const overrides = window.__CHATBOOK_LISTEN_CONFIG__ ?? {};
    const controller = createAmbientController<MediaStream>(
      createBrowserAmbientDeps({
        isOnline: () => store.getSnapshot().online,
        getAiContext: () => store.getAiContext(),
      }),
      {
        onSuggestions: (result) => applyAmbientBatch(result),
        onSpeechDetected: () => store.recordAmbientSpeech(),
        onNetworkDegraded: () => {
          store.reportNetworkDegraded();
          controllerRef.current?.setOnline(false);
        },
        onAuthPaused: () => {
          store.reportAuthPaused();
          controllerRef.current?.setOnline(false);
        },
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
    const onVisibility = () => {
      const visible = !document.hidden;
      store.setDocumentVisible(visible);
      controller.setVisible(visible);
    };
    const onWindowBlur = () => {
      cancelActiveDrag();
      flushBufferedAmbient();
    };

    document.addEventListener("pointerup", onGesture, { passive: true });
    document.addEventListener("touchend", onGesture, { passive: true });
    document.addEventListener("click", onGesture, { passive: true });
    document.addEventListener("keydown", onGesture, { passive: true });
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onWindowBlur);

    controller.start();

    return () => {
      document.removeEventListener("pointerup", onGesture);
      document.removeEventListener("touchend", onGesture);
      document.removeEventListener("click", onGesture);
      document.removeEventListener("keydown", onGesture);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onWindowBlur);
      controller.stop();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [applyAmbientBatch, cancelActiveDrag, flushBufferedAmbient, store]);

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
      const snap = snapshotRef.current;
      if (busy.current || snap.waiting || dragRef.current !== null) {
        return;
      }
      const active =
        snap.deck.at >= 0 ? (snap.deck.cards[snap.deck.at]?.card ?? null) : null;
      if (!active && snap.error) {
        if (
          event.key === "ArrowRight" ||
          event.key === "ArrowLeft" ||
          event.key === "ArrowDown" ||
          event.key === " " ||
          event.key === "Enter"
        ) {
          event.preventDefault();
          void store.init();
          return;
        }
      }

      if (
        event.key === "ArrowDown" ||
        event.key === " " ||
        event.key === "ArrowRight"
      ) {
        event.preventDefault();
        commitShiftUp();
      } else if (
        event.key === "ArrowUp" ||
        event.key === "Backspace" ||
        event.key === "ArrowLeft"
      ) {
        event.preventDefault();
        if (snap.deck.at > 0) {
          back();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [back, commitShiftUp, store]);

  const currentKey =
    deck.at >= 0 ? `${deck.at}:${view?.card?.ref ?? "empty"}` : "";

  useLayoutEffect(() => {
    if (deck.at >= 0 && currentKey !== shownKey.current) {
      shownKey.current = currentKey;
      window.clearTimeout(timer.current);
      timer.current = undefined;
      const p = pending.current;
      const promotedRef = promotedUnderlayRef.current;
      pending.current = null;
      promotedUnderlayRef.current = null;
      busy.current = false;
      if (p === "shift" && promotedRef && view?.card?.ref === promotedRef) {
        // Underlay sheet was already revealed in place underneath during the upward shift:
        // promote directly at rest with zero flash or re-bounce!
        placeRest(0);
      } else if (p !== null) {
        enterRise();
      } else {
        placeRest(0);
      }
      flushBufferedAmbient();
    } else if (pending.current !== null && !waiting && !busy.current) {
      pending.current = null;
      promotedUnderlayRef.current = null;
      springBack();
    }
  }, [
    currentKey,
    deck.at,
    enterRise,
    flushBufferedAmbient,
    placeRest,
    springBack,
    view?.card?.ref,
    waiting,
  ]);

  const showWaiting = waiting && !view?.card;

  return (
    <div className="wrap pick">
      <h1 className="sr-only">Chat Book</h1>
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
        <div className="underlay-sheet" ref={underlayRef} aria-hidden="true" inert>
          {peekCard ? (
            <div className="underlay-body">
              <p className="underlay-opener">{peekCard.topic.opener}</p>
            </div>
          ) : null}
        </div>
        <div className="deal" ref={cardRef}>
          {view?.card ? <TopicCard card={view.card} key={view.card.ref} /> : null}
        </div>
      </div>
    </div>
  );
}
