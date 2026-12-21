export const composerGeometry = { cornerRadius: 30, horizontalInset: 16, keyboardGap: 8, restingGap: 8, pillHeight: 55 } as const;

const MAX_EXPECTED_SAFE_BOTTOM = 44;
const MAX_COMPOSER_ORIGIN_BOTTOM_DRIFT = 12;

export interface ComposerMorphOrigin {
  id: string; x: number; y: number; width: number; height: number;
  windowWidth: number; windowHeight: number;
}

export function maxComposerRestingBottom(safeBottom: number): number {
  const safe = Number.isFinite(safeBottom) && safeBottom > 0 ? safeBottom : 0;
  return Math.max(safe, MAX_EXPECTED_SAFE_BOTTOM) + composerGeometry.restingGap + MAX_COMPOSER_ORIGIN_BOTTOM_DRIFT;
}

function usableOrigin(origin: ComposerMorphOrigin | null, width: number, height: number, safeBottom = 0): origin is ComposerMorphOrigin {
  if (!origin
    || ![origin.x, origin.y, origin.width, origin.height, origin.windowWidth, origin.windowHeight].every(Number.isFinite)
    || !(width > 0) || !(height > 0)
    || Math.abs(origin.windowWidth - width) >= 1 || Math.abs(origin.windowHeight - height) >= 1
    || origin.width <= 0 || origin.height < composerGeometry.pillHeight * 0.5 || origin.height > composerGeometry.pillHeight * 2
    || origin.y < 0 || origin.y + origin.height > height) {
    return false;
  }
  const restingBottom = height - origin.y - origin.height;
  return restingBottom >= 0 && restingBottom <= maxComposerRestingBottom(safeBottom);
}

export function isPlausibleComposerOrigin(
  origin: ComposerMorphOrigin | null,
  width: number,
  height: number,
  safeBottom = 0,
): origin is ComposerMorphOrigin {
  return usableOrigin(origin, width, height, safeBottom);
}

export function composerRestingBottom(origin: ComposerMorphOrigin | null, width: number, height: number, safeBottom: number): number {
  if (usableOrigin(origin, width, height, safeBottom)) return height - origin.y - origin.height;
  return safeBottom + composerGeometry.restingGap;
}

export function composerPillHeight(origin: ComposerMorphOrigin | null, width: number, height: number, safeBottom = 0): number {
  return usableOrigin(origin, width, height, safeBottom) ? origin.height : composerGeometry.pillHeight;
}

export function composerBottomContentPadding(desiredBottom: number, layerBottom: number, innerPadding: number): number {
  return Math.max(0, desiredBottom - layerBottom - innerPadding);
}

export const composerRowChrome = { expanded: 78, collapsed: 22, verticalPadding: 12 } as const;
