import { useLayoutEffect, useMemo, useRef } from 'react';

export const VOICE_DRAFT_TAP_MAX_DRIFT_PT = 10;

type TouchPoint = {
  // Fabric sends a numeric ID even though the legacy RN types declare a string.
  identifier?: number | string;
  pageX?: number;
  pageY?: number;
};

type TouchEvent = {
  nativeEvent: TouchPoint & {
    changedTouches?: readonly TouchPoint[];
    targetTouches?: readonly TouchPoint[];
    touches?: readonly TouchPoint[];
  };
};

function changedPoints(event: TouchEvent): readonly TouchPoint[] {
  const { nativeEvent } = event;
  if (nativeEvent.changedTouches?.length) return nativeEvent.changedTouches;
  return nativeEvent.identifier != null || nativeEvent.pageX != null || nativeEvent.pageY != null
    ? [nativeEvent]
    : [];
}

function finitePosition(point: TouchPoint): point is TouchPoint & { pageX: number; pageY: number } {
  return Number.isFinite(point.pageX) && Number.isFinite(point.pageY);
}

export function createVoiceDraftTapTracker(onTap: () => void) {
  const origins = new Map<number | string, TouchPoint>();
  let suppressTap = false;
  function reset() {
    origins.clear();
    suppressTap = false;
  }
  function activate() {
    reset();
    onTap();
  }
  function inspect(points: readonly TouchPoint[]) {
    let tracked = false;
    for (const point of points) {
      if (point.identifier == null) {
        suppressTap = true;
        continue;
      }
      const origin = origins.get(point.identifier);
      if (!origin) continue;
      tracked = true;
      if (!finitePosition(origin) || !finitePosition(point) ||
          Math.hypot(point.pageX - origin.pageX, point.pageY - origin.pageY) > VOICE_DRAFT_TAP_MAX_DRIFT_PT) {
        suppressTap = true;
      }
    }
    return tracked;
  }
  function inspectTouch(event: TouchEvent) {
    inspect(changedPoints(event));
  }
  return {
    reset,
    onTouchStart(event: TouchEvent) {
      const changed = changedPoints(event);
      // Fabric batches changed touches for the whole root, even when targets differ.
      const targets = event.nativeEvent.targetTouches;
      const started = targets ? changed.filter((point) =>
        targets.some(({ identifier }) => identifier === point.identifier)) : changed;
      // touches is root-wide. Only an earlier touch that we actually tracked can
      // extend this gesture. Exclude new IDs, which Fabric may have recycled.
      const continuing = event.nativeEvent.touches?.some(({ identifier }) =>
        identifier != null && origins.has(identifier) && !started.some((point) => point.identifier === identifier));
      if (!continuing) reset();
      for (const point of started) {
        const { identifier, pageX, pageY } = point;
        if (identifier == null || !finitePosition(point)) suppressTap = true;
        if (identifier != null) origins.set(identifier, { pageX, pageY });
      }
    },
    onTouchMove: inspectTouch,
    onTouchEnd: inspectTouch,
    onTouchCancel: reset,
    onAccessibilityTap: activate,
    onPress(event: TouchEvent) {
      const points = changedPoints(event);
      if (points.length === 0) {
        // Non-touch Pressable activation must not inherit a previous drag.
        activate();
        return;
      }
      // A release can arrive before onTouchEnd, or without the last move.
      const isTap = inspect(points) && !suppressTap;
      reset();
      if (isTap) onTap();
    },
  };
}

export function useVoiceDraftTapToStop(onTap: () => void, listening: boolean, sessionId: string) {
  const onTapRef = useRef(onTap);
  useLayoutEffect(() => { onTapRef.current = onTap; }, [onTap]);
  const current = useRef<ReturnType<typeof createVoiceDraftTapTracker> | null>(null);
  const tracker = useMemo(() => {
    const next = createVoiceDraftTapTracker(() => {
      if (listening && current.current === next) onTapRef.current();
    });
    return next;
  }, [listening, sessionId]);
  useLayoutEffect(() => {
    current.current = tracker;
    return () => {
      current.current = null;
      tracker.reset();
    };
  }, [tracker]);
  const { reset: _reset, ...handlers } = tracker;
  return handlers;
}
