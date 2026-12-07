import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

export interface DragItemMetric {
  top: number;
  height: number;
}

export interface DragBoxMetric {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Given the pointer's Y coordinate relative to the list container and each item's
 * initial {top, height} in list coordinates, return the target index for `fromIdx`.
 */
export function computeDragTargetIndex(
  pointerYInList: number,
  metrics: readonly DragItemMetric[],
  fromIdx: number,
): number {
  if (metrics.length <= 1) return fromIdx;
  let slot = 0;
  for (let i = 0; i < metrics.length; i++) {
    const m = metrics[i]!;
    if (pointerYInList > m.top + m.height / 2) {
      slot = i + 1;
    }
  }
  return Math.max(0, Math.min(metrics.length - 1, slot > fromIdx ? slot - 1 : slot));
}

/**
 * Given the pointer's (x, y) coordinates relative to a flex-wrap container and each
 * item's initial box metrics, return the target index for `fromIdx`.
 */
export function computeInlineDragTargetIndex(
  pointerX: number,
  pointerY: number,
  metrics: readonly DragBoxMetric[],
  fromIdx: number,
): number {
  if (metrics.length <= 1) return fromIdx;
  let bestRowDist = Infinity;
  for (const m of metrics) {
    const dy =
      pointerY < m.top ? m.top - pointerY : pointerY > m.top + m.height ? pointerY - (m.top + m.height) : 0;
    if (dy < bestRowDist) bestRowDist = dy;
  }
  let firstInRow = -1;
  let lastInRow = -1;
  for (let i = 0; i < metrics.length; i++) {
    const m = metrics[i]!;
    const dy =
      pointerY < m.top ? m.top - pointerY : pointerY > m.top + m.height ? pointerY - (m.top + m.height) : 0;
    if (dy <= bestRowDist + 4) {
      if (firstInRow === -1) firstInRow = i;
      lastInRow = i;
    }
  }
  if (firstInRow === -1) return fromIdx;
  let slot = firstInRow;
  for (let i = firstInRow; i <= lastInRow; i++) {
    const m = metrics[i]!;
    if (pointerX > m.left + m.width / 2) {
      slot = i + 1;
    }
  }
  return Math.max(0, Math.min(metrics.length - 1, slot > fromIdx ? slot - 1 : slot));
}

/** Return a new array with the item at `fromIdx` moved to `toIdx`. */
export function reorderArray<T>(items: readonly T[], fromIdx: number, toIdx: number): T[] {
  if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0 || fromIdx >= items.length || toIdx >= items.length) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved!);
  return next;
}

function findScrollParent(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur) {
    const overflowY = window.getComputedStyle(cur).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && cur.scrollHeight > cur.clientHeight) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null;
}

export interface DragReorderState {
  fromIdx: number;
  overIdx: number;
  deltaY: number;
  shift: number;
}

interface ActiveDragSession {
  pointerId: number;
  handleEl: HTMLElement;
  fromIdx: number;
  overIdx: number;
  startPointerYInList: number;
  lastClientY: number;
  shift: number;
  metrics: DragItemMetric[];
  scrollParent: HTMLElement | null;
  rafId: number | null;
}

const EDGE_SCROLL_PX = 48;
const MAX_SCROLL_STEP = 14;

/**
 * Pointer-events based vertical drag-to-reorder hook that works on both desktop
 * mice and mobile touch screens (iOS Safari / Android Chrome) without HTML5 DnD.
 */
export function useDragReorder(itemCount: number, onReorder: (fromIdx: number, toIdx: number) => void) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const activeRef = useRef<ActiveDragSession | null>(null);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const [dragState, setDragState] = useState<DragReorderState | null>(null);

  const cleanupSession = useCallback(() => {
    const s = activeRef.current;
    if (!s) return;
    if (s.rafId !== null) {
      cancelAnimationFrame(s.rafId);
    }
    try {
      if (s.handleEl.hasPointerCapture(s.pointerId)) {
        s.handleEl.releasePointerCapture(s.pointerId);
      }
    } catch {
      // Ignore synthetic events or detached elements.
    }
    activeRef.current = null;
    setDragState(null);
  }, []);

  const updatePosition = useCallback((clientY: number) => {
    const s = activeRef.current;
    const listEl = listRef.current;
    if (!s || !listEl) return;

    s.lastClientY = clientY;
    const listTop = listEl.getBoundingClientRect().top;
    const pointerYInList = clientY - listTop;
    const deltaY = pointerYInList - s.startPointerYInList;
    const overIdx = computeDragTargetIndex(pointerYInList, s.metrics, s.fromIdx);
    s.overIdx = overIdx;

    setDragState({
      fromIdx: s.fromIdx,
      overIdx,
      deltaY,
      shift: s.shift,
    });
  }, []);

  // Cancel active drag if the item count changes externally.
  useEffect(() => {
    itemRefs.current.length = itemCount;
    cleanupSession();
  }, [itemCount, cleanupSession]);

  // Cancel active drag on Escape or unmount.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && activeRef.current) {
        e.preventDefault();
        e.stopPropagation();
        cleanupSession();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      cleanupSession();
    };
  }, [cleanupSession]);

  const setItemRef = useCallback((idx: number, el: HTMLElement | null) => {
    itemRefs.current[idx] = el;
  }, []);

  const getHandleProps = useCallback(
    (idx: number) => ({
      onDragStart: (e: ReactDragEvent) => e.preventDefault(),
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (itemCount <= 1 || activeRef.current) return;
        if (e.pointerType === "mouse" && e.button !== 0) return;

        const listEl = listRef.current;
        if (!listEl) return;

        const listTop = listEl.getBoundingClientRect().top;
        const metrics: DragItemMetric[] = [];
        for (let i = 0; i < itemCount; i++) {
          const el = itemRefs.current[i];
          if (!el) return;
          const rect = el.getBoundingClientRect();
          metrics.push({ top: rect.top - listTop, height: rect.height });
        }

        const gap =
          metrics.length >= 2
            ? Math.max(0, metrics[1]!.top - (metrics[0]!.top + metrics[0]!.height))
            : 8;
        const shift = metrics[idx]!.height + gap;

        e.preventDefault();
        const handleEl = e.currentTarget;
        try {
          handleEl.setPointerCapture(e.pointerId);
        } catch {
          // Fallback if pointer capture isn't supported on synthetic events.
        }

        const session: ActiveDragSession = {
          pointerId: e.pointerId,
          handleEl,
          fromIdx: idx,
          overIdx: idx,
          startPointerYInList: e.clientY - listTop,
          lastClientY: e.clientY,
          shift,
          metrics,
          scrollParent: findScrollParent(listEl),
          rafId: null,
        };
        activeRef.current = session;
        setDragState({ fromIdx: idx, overIdx: idx, deltaY: 0, shift });

        const tickAutoScroll = () => {
          const cur = activeRef.current;
          if (!cur) return;
          const sp = cur.scrollParent;
          if (sp) {
            const isDoc = sp === document.scrollingElement;
            const rect = isDoc
              ? { top: 0, bottom: window.innerHeight }
              : sp.getBoundingClientRect();
            let scrollBy = 0;
            if (cur.lastClientY < rect.top + EDGE_SCROLL_PX) {
              const ratio = (rect.top + EDGE_SCROLL_PX - cur.lastClientY) / EDGE_SCROLL_PX;
              scrollBy = -Math.ceil(Math.min(1, ratio) * MAX_SCROLL_STEP);
            } else if (cur.lastClientY > rect.bottom - EDGE_SCROLL_PX) {
              const ratio = (cur.lastClientY - (rect.bottom - EDGE_SCROLL_PX)) / EDGE_SCROLL_PX;
              scrollBy = Math.ceil(Math.min(1, ratio) * MAX_SCROLL_STEP);
            }
            if (scrollBy !== 0) {
              const prevTop = sp.scrollTop;
              sp.scrollTop += scrollBy;
              if (sp.scrollTop !== prevTop) {
                updatePosition(cur.lastClientY);
              }
            }
          }
          cur.rafId = requestAnimationFrame(tickAutoScroll);
        };
        session.rafId = requestAnimationFrame(tickAutoScroll);
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        if (!s || s.pointerId !== e.pointerId) return;
        e.preventDefault();
        updatePosition(e.clientY);
      },
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        if (!s || s.pointerId !== e.pointerId) return;
        const { fromIdx, overIdx } = s;
        cleanupSession();
        if (fromIdx !== overIdx) {
          onReorderRef.current(fromIdx, overIdx);
        }
      },
      onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        if (!s || s.pointerId !== e.pointerId) return;
        cleanupSession();
      },
      onLostPointerCapture: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        if (!s || s.pointerId !== e.pointerId) return;
        cleanupSession();
      },
    }),
    [cleanupSession, itemCount, updatePosition],
  );

  const getItemStyle = useCallback(
    (idx: number): CSSProperties | undefined => {
      if (!dragState) return undefined;
      if (idx === dragState.fromIdx) {
        return {
          transform: `translate3d(0, ${dragState.deltaY}px, 0)`,
          zIndex: 20,
          position: "relative",
          willChange: "transform",
        };
      }
      let offset = 0;
      if (dragState.fromIdx < dragState.overIdx && idx > dragState.fromIdx && idx <= dragState.overIdx) {
        offset = -dragState.shift;
      } else if (dragState.fromIdx > dragState.overIdx && idx >= dragState.overIdx && idx < dragState.fromIdx) {
        offset = dragState.shift;
      }
      return {
        transform: offset ? `translate3d(0, ${offset}px, 0)` : undefined,
        transition: "transform 150ms cubic-bezier(0.2, 0, 0, 1)",
      };
    },
    [dragState],
  );

  return {
    listRef,
    setItemRef,
    dragState,
    getHandleProps,
    getItemStyle,
  };
}

export interface InlineDragReorderState {
  fromIdx: number;
  overIdx: number;
  deltaX: number;
  deltaY: number;
}

interface ActiveInlineDragSession {
  pointerId: number;
  handleEl: HTMLElement;
  fromIdx: number;
  overIdx: number;
  startX: number;
  startY: number;
  metrics: DragBoxMetric[];
}

/**
 * Pointer-events based drag-to-reorder hook for horizontal / flex-wrap chip lists
 * (desktop mouse + mobile touch).
 */
export function useInlineDragReorder(itemCount: number, onReorder: (fromIdx: number, toIdx: number) => void) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLElement | null>>([]);
  const activeRef = useRef<ActiveInlineDragSession | null>(null);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const [dragState, setDragState] = useState<InlineDragReorderState | null>(null);

  const cleanupSession = useCallback(() => {
    const s = activeRef.current;
    if (!s) return;
    try {
      if (s.handleEl.hasPointerCapture(s.pointerId)) {
        s.handleEl.releasePointerCapture(s.pointerId);
      }
    } catch {
      // Ignore synthetic events or detached elements.
    }
    activeRef.current = null;
    setDragState(null);
  }, []);

  useEffect(() => {
    itemRefs.current.length = itemCount;
    cleanupSession();
  }, [itemCount, cleanupSession]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && activeRef.current) {
        e.preventDefault();
        e.stopPropagation();
        cleanupSession();
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      cleanupSession();
    };
  }, [cleanupSession]);

  const setItemRef = useCallback((idx: number, el: HTMLElement | null) => {
    itemRefs.current[idx] = el;
  }, []);

  const getHandleProps = useCallback(
    (idx: number) => ({
      onDragStart: (e: ReactDragEvent) => e.preventDefault(),
      onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
        if (itemCount <= 1 || activeRef.current) return;
        if (e.pointerType === "mouse" && e.button !== 0) return;

        const listEl = listRef.current;
        if (!listEl) return;

        const listRect = listEl.getBoundingClientRect();
        const metrics: DragBoxMetric[] = [];
        for (let i = 0; i < itemCount; i++) {
          const el = itemRefs.current[i];
          if (!el) return;
          const rect = el.getBoundingClientRect();
          metrics.push({
            left: rect.left - listRect.left,
            top: rect.top - listRect.top,
            width: rect.width,
            height: rect.height,
          });
        }

        e.preventDefault();
        const handleEl = e.currentTarget;
        try {
          handleEl.setPointerCapture(e.pointerId);
        } catch {
          // Fallback if pointer capture isn't supported on synthetic events.
        }

        activeRef.current = {
          pointerId: e.pointerId,
          handleEl,
          fromIdx: idx,
          overIdx: idx,
          startX: e.clientX - listRect.left,
          startY: e.clientY - listRect.top,
          metrics,
        };
        setDragState({ fromIdx: idx, overIdx: idx, deltaX: 0, deltaY: 0 });
      },
      onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        const listEl = listRef.current;
        if (!s || !listEl || s.pointerId !== e.pointerId) return;
        e.preventDefault();
        const listRect = listEl.getBoundingClientRect();
        const px = e.clientX - listRect.left;
        const py = e.clientY - listRect.top;
        const overIdx = computeInlineDragTargetIndex(px, py, s.metrics, s.fromIdx);
        s.overIdx = overIdx;
        setDragState({
          fromIdx: s.fromIdx,
          overIdx,
          deltaX: px - s.startX,
          deltaY: py - s.startY,
        });
      },
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        if (!s || s.pointerId !== e.pointerId) return;
        const { fromIdx, overIdx } = s;
        cleanupSession();
        if (fromIdx !== overIdx) {
          onReorderRef.current(fromIdx, overIdx);
        }
      },
      onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        if (!s || s.pointerId !== e.pointerId) return;
        cleanupSession();
      },
      onLostPointerCapture: (e: ReactPointerEvent<HTMLElement>) => {
        const s = activeRef.current;
        if (!s || s.pointerId !== e.pointerId) return;
        cleanupSession();
      },
    }),
    [cleanupSession, itemCount],
  );

  const getItemStyle = useCallback(
    (idx: number): CSSProperties | undefined => {
      if (!dragState || idx !== dragState.fromIdx) return undefined;
      return {
        transform: `translate3d(${dragState.deltaX}px, ${dragState.deltaY}px, 0)`,
        zIndex: 20,
        position: "relative",
        willChange: "transform",
      };
    },
    [dragState],
  );

  return {
    listRef,
    setItemRef,
    dragState,
    getHandleProps,
    getItemStyle,
  };
}
