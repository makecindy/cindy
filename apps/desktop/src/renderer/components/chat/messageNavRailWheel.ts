export interface NavRailWheelDelta {
  deltaX: number;
  deltaY: number;
}

export function forwardNavRailWheel(
  scroller: { scrollBy: (options: ScrollToOptions) => void } | null,
  delta: NavRailWheelDelta,
): void {
  if (!scroller) return;
  scroller.scrollBy({ left: delta.deltaX, top: delta.deltaY });
}
