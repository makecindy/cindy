export function isPreciseWheel(event: WheelEvent): boolean {
  const legacy = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  if (legacy) return legacy === -3 * event.deltaY;
  return event.deltaMode === 0 && !Number.isInteger(event.deltaY);
}

export function pinchZoomFactor(deltaY: number): number {
  return Math.exp(-Math.max(-50, Math.min(50, deltaY)) / 100);
}

export const WHEEL_GESTURE_GAP_MS = 220;
