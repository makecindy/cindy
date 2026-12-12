export const TOP_DOCK_HEADER_OFFSET = 54;
export const DOCK_SNAP_THRESHOLD = 34;

export function clampFloatingY(y: number, minY: number, maxY: number): number {
  const safeMax = Math.max(minY, maxY);
  return Math.max(minY, Math.min(safeMax, y));
}

export function shouldSnapFloatingBarToDock(
  y: number,
  dockTop: number,
  velocityY = 0,
): boolean {
  if (y <= dockTop + DOCK_SNAP_THRESHOLD) return true;
  if (velocityY < -0.6 && y <= dockTop + 96) return true;
  return false;
}

export function resolveCollapsedPillSnapX(
  x: number,
  pillWidth: number,
  windowWidth: number,
  edgeMargin: number,
  velocityX = 0,
): { edge: 'left' | 'right'; x: number } {
  const leftX = edgeMargin;
  const rightX = Math.max(edgeMargin, windowWidth - pillWidth - edgeMargin);
  if (velocityX < -0.45) return { edge: 'left', x: leftX };
  if (velocityX > 0.45) return { edge: 'right', x: rightX };
  const centerX = x + pillWidth / 2;
  return centerX < windowWidth / 2
    ? { edge: 'left', x: leftX }
    : { edge: 'right', x: rightX };
}
