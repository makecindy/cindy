import { useCallback, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';

export const MIN_FULL_SWIPE_DISTANCE = 160;
export const MAX_FULL_SWIPE_DISTANCE = 248;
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
  const fullSwipeThreshold = rowWidth > 0 ? fullSwipeDistance(rowWidth) : Infinity;
  return { rowWidth, fullSwipeThreshold, onRowLayout };
}
