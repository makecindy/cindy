import type { Point, Rectangle } from 'electron';

export type OverlayPlacementDisplay = {
  id: number;
  workArea: Rectangle;
};

type ClampInput = {
  bounds: Rectangle;
  workArea: Rectangle;
  contentInset: number;
  edgePadding: number;
};

export type ResolveDraggedOverlayBoundsInput = {
  startBounds: Rectangle;
  startCursor: Point;
  cursor: Point;
  displays: OverlayPlacementDisplay[];
  contentInset: number;
  edgePadding: number;
  snapThresholdX: number;
};

export type SavedOverlayPosition = {
  x: number;
  y: number;
  displayId?: number;
  ratioX?: number;
  ratioY?: number;
  updatedAt: number;
};

function normalizeRatio(value: unknown): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  const ratio = value as number;
  if (ratio < 0 || ratio > 1) return undefined;
  return ratio;
}

export function normalizeSavedOverlayPosition(value: unknown): SavedOverlayPosition | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<SavedOverlayPosition>;
  if (!Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) return null;
  return {
    x: candidate.x as number,
    y: candidate.y as number,
    displayId: Number.isFinite(candidate.displayId) ? (candidate.displayId as number) : undefined,
    ratioX: normalizeRatio(candidate.ratioX),
    ratioY: normalizeRatio(candidate.ratioY),
    updatedAt: Number.isFinite(candidate.updatedAt) ? (candidate.updatedAt as number) : 0,
  };
}

export function computeOverlayPositionRatio(
  bounds: Rectangle,
  workArea: Rectangle,
): { ratioX: number; ratioY: number } {
  const center = boundsCenter(bounds);
  return {
    ratioX: clampRatio(workArea.width > 0 ? (center.x - workArea.x) / workArea.width : 0.5),
    ratioY: clampRatio(workArea.height > 0 ? (center.y - workArea.y) / workArea.height : 0.5),
  };
}

export type ResolveOverlayInitialBoundsInput = {
  savedPosition: SavedOverlayPosition | null;
  displays: OverlayPlacementDisplay[];
  activeDisplay: OverlayPlacementDisplay | null;
  size: { width: number; height: number };
  contentInset: number;
  edgePadding: number;
  fallbackBounds: Rectangle;
};

function rectContainsPoint(rect: Rectangle, point: Point): boolean {
  return (
    point.x >= rect.x &&
    point.x < rect.x + rect.width &&
    point.y >= rect.y &&
    point.y < rect.y + rect.height
  );
}

function findDisplayContainingPoint(
  displays: OverlayPlacementDisplay[],
  point: Point,
): OverlayPlacementDisplay | null {
  return displays.find((display) => rectContainsPoint(display.workArea, point)) ?? null;
}

function findNearestDisplay(
  displays: OverlayPlacementDisplay[],
  point: Point,
): OverlayPlacementDisplay | null {
  let nearest: OverlayPlacementDisplay | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (const display of displays) {
    const { workArea } = display;
    const dx = Math.max(workArea.x - point.x, 0, point.x - (workArea.x + workArea.width));
    const dy = Math.max(workArea.y - point.y, 0, point.y - (workArea.y + workArea.height));
    const distance = dx * dx + dy * dy;
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearest = display;
    }
  }
  return nearest;
}

function boundsCenter(bounds: Rectangle): Point {
  return {
    x: bounds.x + bounds.width / 2,
    y: bounds.y + bounds.height / 2,
  };
}

function clampRatio(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

export function isBoundsCenterOnDisplay(
  bounds: Rectangle,
  displays: OverlayPlacementDisplay[],
): boolean {
  return findDisplayContainingPoint(displays, boundsCenter(bounds)) !== null;
}

export function clampOverlayBoundsToWorkArea({
  bounds,
  workArea,
  contentInset,
  edgePadding,
}: ClampInput): Rectangle {
  const margin = edgePadding - contentInset;
  const minX = workArea.x + margin;
  const maxX = workArea.x + workArea.width - bounds.width - margin;
  const minY = workArea.y + margin;
  const maxY = workArea.y + workArea.height - bounds.height - margin;
  const x = maxX < minX
    ? workArea.x + Math.round((workArea.width - bounds.width) / 2)
    : Math.min(Math.max(bounds.x, minX), maxX);
  const y = maxY < minY
    ? workArea.y + Math.round((workArea.height - bounds.height) / 2)
    : Math.min(Math.max(bounds.y, minY), maxY);
  return { x: Math.round(x), y: Math.round(y), width: bounds.width, height: bounds.height };
}

export function resolveDraggedOverlayBounds({
  startBounds,
  startCursor,
  cursor,
  displays,
  contentInset,
  edgePadding,
  snapThresholdX,
}: ResolveDraggedOverlayBoundsInput): Rectangle {
  const candidate: Rectangle = {
    x: startBounds.x + (cursor.x - startCursor.x),
    y: startBounds.y + (cursor.y - startCursor.y),
    width: startBounds.width,
    height: startBounds.height,
  };
  if (displays.length === 0) return candidate;
  const center = boundsCenter(candidate);
  const display = findDisplayContainingPoint(displays, center)
    ?? findNearestDisplay(displays, center);
  if (!display) return candidate;

  const clamped = clampOverlayBoundsToWorkArea({
    bounds: candidate,
    workArea: display.workArea,
    contentInset,
    edgePadding,
  });

  const cardCenterX = clamped.x + clamped.width / 2;
  const workAreaCenterX = display.workArea.x + display.workArea.width / 2;
  if (Math.abs(cardCenterX - workAreaCenterX) <= snapThresholdX) {
    return clampOverlayBoundsToWorkArea({
      bounds: { ...clamped, x: Math.round(workAreaCenterX - clamped.width / 2) },
      workArea: display.workArea,
      contentInset,
      edgePadding,
    });
  }
  return clamped;
}

function boundsFromRatio(
  ratio: { ratioX: number; ratioY: number },
  workArea: Rectangle,
  size: { width: number; height: number },
): Rectangle {
  return {
    x: Math.round(workArea.x + workArea.width * ratio.ratioX - size.width / 2),
    y: Math.round(workArea.y + workArea.height * ratio.ratioY - size.height / 2),
    width: size.width,
    height: size.height,
  };
}

export function resolveOverlayInitialBounds({
  savedPosition,
  displays,
  activeDisplay,
  size,
  contentInset,
  edgePadding,
  fallbackBounds,
}: ResolveOverlayInitialBoundsInput): Rectangle {
  if (!savedPosition || displays.length === 0) return fallbackBounds;
  if (!Number.isFinite(savedPosition.x) || !Number.isFinite(savedPosition.y)) return fallbackBounds;
  const saved: Rectangle = {
    x: Math.round(savedPosition.x),
    y: Math.round(savedPosition.y),
    width: size.width,
    height: size.height,
  };
  const savedDisplay = savedPosition.displayId !== undefined
    ? displays.find((display) => display.id === savedPosition.displayId) ?? null
    : findDisplayContainingPoint(displays, boundsCenter(saved));
  if (!savedDisplay) return fallbackBounds;
  const targetDisplay = activeDisplay ?? savedDisplay;
  const savedRatio = savedPosition.ratioX !== undefined && savedPosition.ratioY !== undefined
    ? { ratioX: savedPosition.ratioX, ratioY: savedPosition.ratioY }
    : null;
  const savedCoordsUsable = rectContainsPoint(savedDisplay.workArea, boundsCenter(saved));
  if (!savedRatio) {
    if (!savedCoordsUsable) return fallbackBounds;
    if (targetDisplay.id === savedDisplay.id) {
      return clampOverlayBoundsToWorkArea({
        bounds: saved,
        workArea: targetDisplay.workArea,
        contentInset,
        edgePadding,
      });
    }
  }
  const bounds = boundsFromRatio(
    savedRatio ?? computeOverlayPositionRatio(saved, savedDisplay.workArea),
    targetDisplay.workArea,
    size,
  );
  return clampOverlayBoundsToWorkArea({
    bounds,
    workArea: targetDisplay.workArea,
    contentInset,
    edgePadding,
  });
}

export function normalizeFocusedWindowFrame(value: unknown): Rectangle | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<Rectangle>;
  if (!Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) return null;
  if (!Number.isFinite(candidate.width) || !Number.isFinite(candidate.height)) return null;
  if ((candidate.width as number) <= 0 || (candidate.height as number) <= 0) return null;
  return {
    x: candidate.x as number,
    y: candidate.y as number,
    width: candidate.width as number,
    height: candidate.height as number,
  };
}
