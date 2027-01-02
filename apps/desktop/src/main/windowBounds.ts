export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenPoint {
  x: number;
  y: number;
}

const DROP_WINDOW_POINTER_OFFSET = { x: 80, y: 24 };
const BESIDE_WINDOW_GAP = 12;
const SESSION_DRAG_PREVIEW_POINTER_OFFSET = { x: 8, y: 8 };

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function isPointInWindowBounds(point: ScreenPoint, bounds: WindowBounds): boolean {
  return (
    point.x >= bounds.x &&
    point.x < bounds.x + bounds.width &&
    point.y >= bounds.y &&
    point.y < bounds.y + bounds.height
  );
}

export function isPointInsideAnyWindow(
  point: ScreenPoint,
  windows: readonly WindowBounds[],
): boolean {
  return windows.some((bounds) => isPointInWindowBounds(point, bounds));
}

export function resolveWindowBoundsNearPoint(
  point: ScreenPoint,
  requestedSize: Pick<WindowBounds, 'width' | 'height'>,
  workArea: WindowBounds,
): WindowBounds {
  const width = Math.min(Math.max(1, Math.round(requestedSize.width)), workArea.width);
  const height = Math.min(Math.max(1, Math.round(requestedSize.height)), workArea.height);
  const maxX = workArea.x + workArea.width - width;
  const maxY = workArea.y + workArea.height - height;
  return {
    x: clamp(Math.round(point.x - DROP_WINDOW_POINTER_OFFSET.x), workArea.x, maxX),
    y: clamp(Math.round(point.y - DROP_WINDOW_POINTER_OFFSET.y), workArea.y, maxY),
    width,
    height,
  };
}

function overlapArea(a: WindowBounds, b: WindowBounds): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return Math.max(0, width) * Math.max(0, height);
}

export function resolveWindowBoundsBeside(
  neighbor: WindowBounds,
  requestedSize: Pick<WindowBounds, 'width' | 'height'>,
  workArea: WindowBounds,
): WindowBounds {
  const width = Math.min(Math.max(1, Math.round(requestedSize.width)), workArea.width);
  const height = Math.min(Math.max(1, Math.round(requestedSize.height)), workArea.height);
  const minX = workArea.x;
  const maxX = workArea.x + workArea.width - width;
  const minY = workArea.y;
  const maxY = workArea.y + workArea.height - height;
  const xs = [
    neighbor.x + neighbor.width + BESIDE_WINDOW_GAP,
    neighbor.x - BESIDE_WINDOW_GAP - width,
    neighbor.x,
    maxX,
    minX,
  ].map((x) => clamp(Math.round(x), minX, maxX));
  const ys = [
    neighbor.y,
    neighbor.y + neighbor.height + BESIDE_WINDOW_GAP,
    neighbor.y - BESIDE_WINDOW_GAP - height,
    maxY,
    minY,
  ].map((y) => clamp(Math.round(y), minY, maxY));
  return xs
    .flatMap((x) => ys.map((y) => ({ x, y, width, height })))
    .reduce((best, next) => (overlapArea(next, neighbor) < overlapArea(best, neighbor) ? next : best));
}

export function resolveSessionDragPreviewBounds(
  point: ScreenPoint,
  workArea: WindowBounds,
  requestedSize: Pick<WindowBounds, 'width' | 'height'> = { width: 320, height: 68 },
): WindowBounds {
  const width = Math.min(Math.max(1, Math.round(requestedSize.width)), workArea.width);
  const height = Math.min(Math.max(1, Math.round(requestedSize.height)), workArea.height);
  const maxX = workArea.x + workArea.width - width;
  const maxY = workArea.y + workArea.height - height;
  return {
    x: clamp(point.x + SESSION_DRAG_PREVIEW_POINTER_OFFSET.x, workArea.x, maxX),
    y: clamp(point.y + SESSION_DRAG_PREVIEW_POINTER_OFFSET.y, workArea.y, maxY),
    width,
    height,
  };
}
