import { useCallback, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';

// Keep the 148-point action panel open without arming the primary action.
export const MIN_FULL_SWIPE_DISTANCE = 160;
// Cap full-swipe distance on wide rows (iPad / landscape / tablets) at 100pt past
// the 148pt two-button panel (~4.8cm on iPad 132pt/in): reachable in one relaxed
// swipe while keeping a generous buffer against accidental short-swipe opens.
export const MAX_FULL_SWIPE_DISTANCE = 248;
// Once armed (the action label is visible), require pulling back 12pt (~2mm) to
// disarm so slight fingertip roll-off on touch-up never cancels an intended release.
export const FULL_SWIPE_DISARM_HYSTERESIS = 12;

export function nextFullSwipeArmed(
  wasArmed: boolean,
  absOffset: number,
  threshold: number,
): boolean {
  'worklet';
  if (!Number.isFinite(threshold) || threshold <= 0) return false;
  return wasArmed
    ? absOffset >= Math.max(0, threshold - FULL_SWIPE_DISARM_HYSTERESIS)
    : absOffset >= threshold;
}

export function fullSwipeDistance(rowWidth: number): number {
  return Math.min(
    MAX_FULL_SWIPE_DISTANCE,
    Math.max(MIN_FULL_SWIPE_DISTANCE, rowWidth * 0.55),
  );
}

export function useTaskRowSwipeWidth() {
  const [rowWidth, setRowWidth] = useState(0);
  const onRowLayout = useCallback((event: LayoutChangeEvent) => {
    setRowWidth(event.nativeEvent.layout.width);
  }, []);
  // A row awaiting layout must never arm a full swipe at zero displacement.
  const fullSwipeThreshold = rowWidth > 0 ? fullSwipeDistance(rowWidth) : Infinity;
  return { rowWidth, fullSwipeThreshold, onRowLayout };
}
