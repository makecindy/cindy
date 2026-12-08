import { useMemo, useRef } from 'react';
import type { GestureResponderEvent } from 'react-native';

export const VOICE_DRAFT_TAP_MAX_DRIFT_PT = 10;

export interface VoiceDraftTapTracker {
  touchStart(x: number, y: number): void;
  touchMove(x: number, y: number): void;
  touchEnd(): void;
  press(): void;
}

export function createVoiceDraftTapTracker(
  onTap: () => void,
  options: { maxDriftPt?: number; defer?: (run: () => void) => void } = {},
): VoiceDraftTapTracker {
  const maxDriftPt = options.maxDriftPt ?? VOICE_DRAFT_TAP_MAX_DRIFT_PT;
  const defer = options.defer ?? ((run: () => void) => { setTimeout(run, 0); });
  let origin: { x: number; y: number } | null = null;
  let dragged = false;
  let touchGeneration = 0;
  const reset = () => {
    origin = null;
    dragged = false;
  };
  return {
    touchStart(x, y) {
      touchGeneration += 1;
      origin = { x, y };
      dragged = false;
    },
    touchMove(x, y) {
      if (!origin || dragged) return;
      if (Math.hypot(x - origin.x, y - origin.y) > maxDriftPt) dragged = true;
    },
    touchEnd() {
      const generation = touchGeneration;
      defer(() => {
        if (generation === touchGeneration) reset();
      });
    },
    press() {
      const wasDrag = dragged;
      reset();
      if (!wasDrag) onTap();
    },
  };
}

export interface VoiceDraftTapHandlers {
  onTouchStart: (event: GestureResponderEvent) => void;
  onTouchMove: (event: GestureResponderEvent) => void;
  onTouchEnd: (event: GestureResponderEvent) => void;
  onTouchCancel: () => void;
  onPress: () => void;
}

export function useVoiceDraftTapToStop(onTap: () => void): VoiceDraftTapHandlers {
  const onTapRef = useRef(onTap);
  onTapRef.current = onTap;
  return useMemo(() => {
    const tracker = createVoiceDraftTapTracker(() => onTapRef.current());
    return {
      onTouchStart: (event) => {
        if ((event.nativeEvent.touches?.length ?? 1) > 1) return;
        tracker.touchStart(event.nativeEvent.pageX, event.nativeEvent.pageY);
      },
      onTouchMove: (event) => tracker.touchMove(event.nativeEvent.pageX, event.nativeEvent.pageY),
      onTouchEnd: (event) => {
        if ((event.nativeEvent.touches?.length ?? 0) > 0) return;
        tracker.touchEnd();
      },
      onTouchCancel: () => tracker.touchEnd(),
      onPress: () => tracker.press(),
    };
  }, []);
}
