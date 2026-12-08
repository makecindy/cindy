import { useLayoutEffect, useMemo, useRef } from 'react';

export const VOICE_DRAFT_TAP_MAX_DRIFT_PT = 10;

type TouchPoint = {
  identifier?: number | string;
  pageX?: number;
  pageY?: number;
};

type TouchEvent = {
  nativeEvent: TouchPoint & {
    changedTouches?: ArrayLike<TouchPoint>;
    targetTouches?: ArrayLike<TouchPoint>;
    touches?: ArrayLike<TouchPoint>;
    pointerType?: string;
    sourceCapabilities?: { firesTouchEvents: boolean } | null;
  };
};

function touchPoints(points: ArrayLike<TouchPoint>): readonly TouchPoint[] {
  return Array.isArray(points) ? points : Array.from(points);
}

function changedPoints(event: TouchEvent): readonly TouchPoint[] {
  const { nativeEvent } = event;
  if (nativeEvent.changedTouches?.length) return touchPoints(nativeEvent.changedTouches);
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
  let endedTrackedTouch = false;
  function reset() {
    origins.clear();
    suppressTap = false;
    endedTrackedTouch = false;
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
      endedTrackedTouch = false;
      const changed = changedPoints(event);
      const { targetTouches, touches } = event.nativeEvent;
      const targets = targetTouches && touchPoints(targetTouches);
      const started = targets ? changed.filter((point) =>
        targets.some(({ identifier }) => identifier === point.identifier)) : changed;
      const continuing = touches && touchPoints(touches).some(({ identifier }) =>
        identifier != null && origins.has(identifier) && !started.some((point) => point.identifier === identifier));
      if (!continuing) reset();
      for (const point of started) {
        const { identifier, pageX, pageY } = point;
        if (identifier == null || !finitePosition(point)) suppressTap = true;
        if (identifier != null) origins.set(identifier, { pageX, pageY });
      }
    },
    onTouchMove: inspectTouch,
    onTouchEnd(event: TouchEvent) {
      endedTrackedTouch = inspect(changedPoints(event));
    },
    onTouchCancel: reset,
    onAccessibilityTap: activate,
    onPress(event: TouchEvent) {
      const { identifier, changedTouches, targetTouches, touches, pointerType, sourceCapabilities } = event.nativeEvent;
      if (identifier == null && changedTouches == null && targetTouches == null && touches == null) {
        if (pointerType !== 'touch' && !sourceCapabilities?.firesTouchEvents) {
          activate();
        } else {
          const isTap = endedTrackedTouch && !suppressTap;
          reset();
          if (isTap) onTap();
        }
        return;
      }
      const isTap = inspect(changedPoints(event)) && !suppressTap;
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
