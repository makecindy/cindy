import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';

import { orderEffortsForDisplay } from '@cindy/model-providers/effort-resolution';
import type { Effort } from '@/lib/userPreferences.types';

export const EFFORT_LONG_PRESS_MS = 200;
export const EFFORT_DRAG_START_PX = 8;
export const EFFORT_SCRUB_COMMIT_MOVE_PX = 4;

export function effortScrubStepPx(stopCount: number): number {
  const lastIndex = Math.max(1, stopCount - 1);
  return Math.max(32, Math.min(48, 160 / lastIndex));
}

export type EffortScrubOutcome = 'committed' | 'idle' | 'cancelled';

export type EffortWriteResult = void | boolean | Promise<void | boolean>;

export interface EffortScrubPosChannel {
  get(): number | null;
  set(pos: number | null): void;
  subscribe(listener: () => void): () => void;
}

export function createEffortScrubPosChannel(): EffortScrubPosChannel {
  let value: number | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (Object.is(value, next)) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const subscribeNoop = () => () => {};
const getNullSnapshot = () => null;

export function useEffortScrubPos(
  channel: EffortScrubPosChannel | null | undefined,
): number | null {
  return useSyncExternalStore(
    channel ? channel.subscribe : subscribeNoop,
    channel ? channel.get : getNullSnapshot,
    getNullSnapshot,
  );
}

interface ScrubGesture {
  pointerId: number;
  anchorElement: HTMLElement;
  downX: number;
  downY: number;
  lastX: number;
  active: boolean;
  onScrubEnd?: UseEffortScrubGestureOptions['onScrubEnd'];
  moved: boolean;
  anchorX: number;
  startIndex: number;
  stepPx: number;
  currentPos: number;
  timer: ReturnType<typeof setTimeout> | null;
  cleanup: (() => void) | null;
}

export interface UseEffortScrubGestureOptions {
  efforts: readonly Effort[];
  effort: Effort | null;
  recommended?: Effort | null;
  canCommitCurrent?: boolean;
  disabled?: boolean;
  onEffortChange: (effort: Effort) => EffortWriteResult;
  onScrubStart?: (anchorElement: HTMLElement, initialPos: number) => void;
  onScrubMove?: (pos: number) => void;
  onScrubEnd?: (outcome: EffortScrubOutcome) => void;
}

export interface UseEffortScrubGestureResult {
  orderedEfforts: readonly Effort[];
  isScrubbing: boolean;
  scrubbingRef: RefObject<boolean>;
  shownEffort: Effort | null;
  previewEffort: Effort | null;
  displayEffort: Effort | null;
  handlePointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  consumeSuppressedClick: (event: ReactMouseEvent<HTMLElement>) => boolean;
  resetPendingEffort: () => void;
}

export function useEffortScrubGesture({
  efforts: rawEfforts,
  effort,
  recommended = null,
  canCommitCurrent = false,
  disabled = false,
  onEffortChange,
  onScrubStart,
  onScrubMove,
  onScrubEnd,
}: UseEffortScrubGestureOptions): UseEffortScrubGestureResult {
  const orderedEfforts = useMemo(() => orderEffortsForDisplay(rawEfforts), [rawEfforts]);

  const [isScrubbing, setIsScrubbing] = useState(false);
  const [previewEffort, setPreviewEffort] = useState<Effort | null>(null);
  const [pendingEffort, setPendingEffort] = useState<{ next: Effort } | null>(null);

  const scrubbingRef = useRef(false);
  const gestureRef = useRef<ScrubGesture | null>(null);
  const suppressNextClickRef = useRef(false);
  const clickSuppressCleanupRef = useRef<(() => void) | null>(null);
  const savedBodyStyleRef = useRef<{ cursor: string; userSelect: string } | null>(null);

  const shownEffort = pendingEffort?.next ?? effort;

  const latestRef = useRef({
    orderedEfforts,
    effort,
    recommended,
    canCommitCurrent,
    shownEffort,
    onEffortChange,
    onScrubStart,
    onScrubMove,
    onScrubEnd,
  });
  latestRef.current = {
    orderedEfforts,
    effort,
    recommended,
    canCommitCurrent,
    shownEffort,
    onEffortChange,
    onScrubStart,
    onScrubMove,
    onScrubEnd,
  };

  const restoreBodyStyle = useCallback(() => {
    const saved = savedBodyStyleRef.current;
    if (!saved) return;
    document.body.style.cursor = saved.cursor;
    document.body.style.userSelect = saved.userSelect;
    savedBodyStyleRef.current = null;
  }, []);

  const disarmClickSuppression = useCallback(() => {
    suppressNextClickRef.current = false;
    const cleanup = clickSuppressCleanupRef.current;
    if (!cleanup) return;
    clickSuppressCleanupRef.current = null;
    cleanup();
  }, []);

  const armClickSuppression = useCallback(() => {
    disarmClickSuppression();
    suppressNextClickRef.current = true;
    const onDocClick = (event: MouseEvent) => {
      if (event.detail > 0) {
        event.preventDefault();
        event.stopPropagation();
        disarmClickSuppression();
      }
    };
    const onDocPointerDown = () => {
      disarmClickSuppression();
    };
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('pointerdown', onDocPointerDown, true);
    clickSuppressCleanupRef.current = () => {
      document.removeEventListener('click', onDocClick, true);
      document.removeEventListener('pointerdown', onDocPointerDown, true);
    };
  }, [disarmClickSuppression]);

  const endGesture = useCallback((): boolean => {
    const gesture = gestureRef.current;
    if (!gesture) return false;
    const wasActive = gesture.active;
    if (gesture.timer !== null) {
      clearTimeout(gesture.timer);
      gesture.timer = null;
    }
    if (gesture.cleanup) {
      const fn = gesture.cleanup;
      gesture.cleanup = null;
      fn();
    }
    gestureRef.current = null;
    scrubbingRef.current = false;
    restoreBodyStyle();
    setIsScrubbing(false);
    setPreviewEffort(null);
    return wasActive;
  }, [restoreBodyStyle]);

  useEffect(() => {
    if (disabled || orderedEfforts.length < 2) {
      // A speed-only row keeps its button but drops the scrub callbacks.
      const finish = gestureRef.current?.onScrubEnd;
      if (endGesture()) {
        armClickSuppression();
        finish?.('cancelled');
      }
    }
  }, [armClickSuppression, disabled, endGesture, orderedEfforts.length]);

  useEffect(
    () => () => {
      const wasActive = endGesture();
      disarmClickSuppression();
      if (wasActive) latestRef.current.onScrubEnd?.('cancelled');
    },
    [disarmClickSuppression, endGesture],
  );

  const commitEffort = useCallback((next: Effort) => {
    const pending = { next };
    setPendingEffort(pending);
    const drop = () => setPendingEffort((cur) => (cur === pending ? null : cur));
    void Promise.resolve(latestRef.current.onEffortChange(next)).then(drop, drop);
  }, []);

  const resetPendingEffort = useCallback(() => {
    setPendingEffort(null);
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (disabled || event.button !== 0 || event.isPrimary === false) return;
      disarmClickSuppression();
      const { orderedEfforts: stops, recommended: rec, shownEffort: currentShown } = latestRef.current;
      if (stops.length < 2) return;

      const prevActive = endGesture();
      if (prevActive) latestRef.current.onScrubEnd?.('cancelled');

      const lastIndex = stops.length - 1;
      const startIndex = currentShown !== null && stops.includes(currentShown)
        ? stops.indexOf(currentShown)
        : (rec && stops.includes(rec)
            ? stops.indexOf(rec)
            : Math.floor(lastIndex / 2));
      const stepPx = effortScrubStepPx(stops.length);

      const gesture: ScrubGesture = {
        pointerId: event.pointerId,
        anchorElement: event.currentTarget,
        downX: event.clientX,
        downY: event.clientY,
        lastX: event.clientX,
        active: false,
        moved: false,
        anchorX: event.clientX,
        startIndex,
        stepPx,
        currentPos: startIndex,
        timer: null,
        cleanup: null,
      };
      gestureRef.current = gesture;

      let previewStops = stops;
      const stopAt = (pos: number): Effort | null => {
        const list = latestRef.current.orderedEfforts;
        previewStops = list;
        if (list.length === 0) return null;
        const idx = Math.min(list.length - 1, Math.max(0, Math.round(pos)));
        return list[idx] ?? null;
      };

      const clampPos = (clientX: number) => {
        const currentLastIndex = Math.max(1, latestRef.current.orderedEfforts.length - 1);
        const delta = clientX - gesture.anchorX;
        return Math.min(currentLastIndex, Math.max(0, gesture.startIndex + delta / gesture.stepPx));
      };

      const activateScrub = (anchorX: number, moved: boolean) => {
        if (gestureRef.current !== gesture || gesture.active) return;
        if (gesture.timer !== null) {
          clearTimeout(gesture.timer);
          gesture.timer = null;
        }
        gesture.active = true;
        gesture.onScrubEnd = latestRef.current.onScrubEnd;
        gesture.moved = moved;
        gesture.anchorX = anchorX;
        gesture.currentPos = gesture.startIndex;
        scrubbingRef.current = true;
        if (!savedBodyStyleRef.current) {
          savedBodyStyleRef.current = {
            cursor: document.body.style.cursor,
            userSelect: document.body.style.userSelect,
          };
        }
        document.body.style.cursor = 'ew-resize';
        document.body.style.userSelect = 'none';
        setIsScrubbing(true);
        setPreviewEffort(stopAt(gesture.startIndex));
        latestRef.current.onScrubStart?.(gesture.anchorElement, gesture.startIndex);
      };

      const onMove = (moveEvent: PointerEvent) => {
        if (gestureRef.current !== gesture || moveEvent.pointerId !== gesture.pointerId) return;
        gesture.lastX = moveEvent.clientX;

        if (!gesture.active) {
          const dx = moveEvent.clientX - gesture.downX;
          const dy = moveEvent.clientY - gesture.downY;
          if (Math.abs(dx) >= EFFORT_DRAG_START_PX && Math.abs(dx) >= Math.abs(dy)) {
            const compensatedAnchor = gesture.downX + Math.sign(dx) * EFFORT_DRAG_START_PX;
            activateScrub(compensatedAnchor, true);
            moveEvent.preventDefault();
            const nextPos = clampPos(moveEvent.clientX);
            gesture.currentPos = nextPos;
            setPreviewEffort(stopAt(nextPos));
            latestRef.current.onScrubMove?.(nextPos);
          } else if (Math.abs(dy) >= EFFORT_DRAG_START_PX && Math.abs(dy) > Math.abs(dx)) {
            armClickSuppression();
            endGesture();
          }
          return;
        }

        moveEvent.preventDefault();
        const delta = moveEvent.clientX - gesture.anchorX;
        if (Math.abs(delta) >= EFFORT_SCRUB_COMMIT_MOVE_PX) {
          gesture.moved = true;
        }
        const nextPos = clampPos(moveEvent.clientX);
        gesture.currentPos = nextPos;
        setPreviewEffort(stopAt(nextPos));
        latestRef.current.onScrubMove?.(nextPos);
      };

      const onUp = (upEvent: PointerEvent) => {
        if (gestureRef.current !== gesture || upEvent.pointerId !== gesture.pointerId) return;
        if (!gesture.active) {
          endGesture();
          return;
        }
        const delta = upEvent.clientX - gesture.anchorX;
        const finalPos = clampPos(upEvent.clientX);
        const finalIndex = Math.round(finalPos);
        const moved = gesture.moved || Math.abs(delta) >= EFFORT_SCRUB_COMMIT_MOVE_PX;
        const {
          orderedEfforts: currentStops,
          shownEffort: liveShown,
          canCommitCurrent: allowSame,
        } = latestRef.current;
        const targetEffort = currentStops[finalIndex];

        armClickSuppression();
        endGesture();

        const anchorChanged = currentStops[gesture.startIndex] !== stops[gesture.startIndex];
        if (moved && (anchorChanged || targetEffort !== previewStops[finalIndex])) {
          latestRef.current.onScrubEnd?.('cancelled');
        } else if (moved) {
          if (targetEffort && (targetEffort !== liveShown || allowSame)) {
            commitEffort(targetEffort);
          }
          latestRef.current.onScrubEnd?.('committed');
        } else {
          latestRef.current.onScrubEnd?.('idle');
        }
      };

      const cancelScrub = () => {
        if (gestureRef.current !== gesture) return;
        const wasActive = gesture.active;
        if (wasActive) armClickSuppression();
        endGesture();
        if (wasActive) latestRef.current.onScrubEnd?.('cancelled');
      };

      const onPointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== gesture.pointerId) return;
        cancelScrub();
      };

      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (gestureRef.current !== gesture || keyEvent.key !== 'Escape') return;
        if (gesture.active) {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          cancelScrub();
          return;
        }
        armClickSuppression();
        endGesture();
      };

      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onPointerCancel);
      document.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('blur', cancelScrub);

      gesture.cleanup = () => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onPointerCancel);
        document.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('blur', cancelScrub);
      };

      gesture.timer = setTimeout(() => {
        gesture.timer = null;
        activateScrub(gesture.lastX, false);
      }, EFFORT_LONG_PRESS_MS);
    },
    [armClickSuppression, commitEffort, disabled, disarmClickSuppression, endGesture],
  );

  const consumeSuppressedClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>): boolean => {
      if (suppressNextClickRef.current && event.detail > 0) {
        disarmClickSuppression();
        event.preventDefault();
        event.stopPropagation();
        return true;
      }
      return false;
    },
    [disarmClickSuppression],
  );

  const displayEffort = previewEffort ?? shownEffort;

  return {
    orderedEfforts,
    isScrubbing,
    scrubbingRef,
    shownEffort,
    previewEffort,
    displayEffort,
    handlePointerDown,
    consumeSuppressedClick,
    resetPendingEffort,
  };
}

export interface EffortQuickMenuActiveState<TKey> {
  key: TKey;
  element: HTMLElement;
  scrubbing: boolean;
}

export interface EffortQuickMenuController<TKey> {
  active: EffortQuickMenuActiveState<TKey> | null;
  scrubbingRef: RefObject<boolean>;
  dragChannel: EffortScrubPosChannel;
  isOpen: (key: TKey) => boolean;
  toggle: (key: TKey, element: HTMLElement) => void;
  openForScrub: (key: TKey, element: HTMLElement, initialPos: number) => void;
  updateScrubPos: (pos: number) => void;
  endScrub: (key: TKey, outcome: EffortScrubOutcome) => void;
  close: () => void;
  closeIf: (key: TKey) => void;
}

export function useEffortQuickMenuState<TKey>(
  isSameKey: (a: TKey, b: TKey) => boolean,
  options?: { onBeforeOpen?: () => void },
): EffortQuickMenuController<TKey> {
  const [active, setActive] = useState<EffortQuickMenuActiveState<TKey> | null>(null);
  const scrubbingRef = useRef(false);
  const dragChannelRef = useRef<EffortScrubPosChannel | null>(null);
  if (dragChannelRef.current === null) {
    dragChannelRef.current = createEffortScrubPosChannel();
  }
  const dragChannel = dragChannelRef.current;

  const isSameKeyRef = useRef(isSameKey);
  isSameKeyRef.current = isSameKey;
  const onBeforeOpenRef = useRef(options?.onBeforeOpen);
  onBeforeOpenRef.current = options?.onBeforeOpen;

  const close = useCallback(() => {
    scrubbingRef.current = false;
    dragChannel.set(null);
    setActive(null);
  }, [dragChannel]);

  const closeIf = useCallback(
    (key: TKey) => {
      setActive((current) => {
        if (!current || !isSameKeyRef.current(current.key, key)) return current;
        scrubbingRef.current = false;
        dragChannel.set(null);
        return null;
      });
    },
    [dragChannel],
  );

  const toggle = useCallback(
    (key: TKey, element: HTMLElement) => {
      scrubbingRef.current = false;
      dragChannel.set(null);
      onBeforeOpenRef.current?.();
      setActive((current) => {
        if (current && isSameKeyRef.current(current.key, key)) return null;
        return { key, element, scrubbing: false };
      });
    },
    [dragChannel],
  );

  const openForScrub = useCallback(
    (key: TKey, element: HTMLElement, initialPos: number) => {
      onBeforeOpenRef.current?.();
      scrubbingRef.current = true;
      dragChannel.set(initialPos);
      setActive({ key, element, scrubbing: true });
    },
    [dragChannel],
  );

  const updateScrubPos = useCallback(
    (pos: number) => {
      dragChannel.set(pos);
    },
    [dragChannel],
  );

  const endScrub = useCallback(
    (key: TKey, outcome: EffortScrubOutcome) => {
      scrubbingRef.current = false;
      dragChannel.set(null);
      setActive((current) => {
        if (!current || !isSameKeyRef.current(current.key, key)) return current;
        if (outcome === 'idle') return { ...current, scrubbing: false };
        return null;
      });
    },
    [dragChannel],
  );

  const isOpen = useCallback(
    (key: TKey) => !!active && isSameKeyRef.current(active.key, key),
    [active],
  );

  return {
    active,
    scrubbingRef,
    dragChannel,
    isOpen,
    toggle,
    openForScrub,
    updateScrubPos,
    endScrub,
    close,
    closeIf,
  };
}
