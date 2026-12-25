import { HERO, LOGIN_GROUP, WORDMARK } from './loginDesignTokens';

export const LOGIN_STAGE_WIDTH = 1819;
export const LOGIN_STAGE_HEIGHT = 2098;

export function desktopScale(w: number, h: number): { scale: number } {
  const heightFit = h / LOGIN_STAGE_HEIGHT;
  const panelGuard = (w - 24) / 680;
  return { scale: Math.min(1, heightFit, panelGuard) };
}

export function sloganShiftX(viewportWidth: number, scale: number): number {
  const visibleHalf = viewportWidth / 2 / scale;
  const overflow = 1647.22 - 909.5 + 20 - visibleHalf;
  return overflow > 0 ? -Math.ceil(overflow) : 0;
}

export const PANEL_FIXED_SCALE = 0.5;

export interface PanelPlacement {
  scale: number;
  centerX: number;
  topY: number;
}

export function panelPlacement(
  w: number,
  h: number,
  groupY: number,
  bottomReserve = 0,
): PanelPlacement {
  const { scale: brandScale } = desktopScale(w, h);
  const panelHeight = LOGIN_GROUP.height * PANEL_FIXED_SCALE;
  const anchorCenterY =
    h / 2 + (groupY + LOGIN_GROUP.height / 2 - LOGIN_STAGE_HEIGHT / 2) * brandScale;
  const brandBottomY = h / 2 + (1209 - LOGIN_STAGE_HEIGHT / 2) * brandScale;
  let topY = anchorCenterY - panelHeight / 2;
  topY = Math.max(topY, brandBottomY + 24);
  topY = Math.min(topY, h - 24 - panelHeight - bottomReserve);
  topY = Math.max(topY, 24);
  return {
    scale: PANEL_FIXED_SCALE,
    centerX: w / 2 + (910 - LOGIN_STAGE_WIDTH / 2) * PANEL_FIXED_SCALE,
    topY,
  };
}

export interface BrandPlacement {
  scale: number;
  translateY: number;
}

function brandPlacementForPanelTop(
  h: number,
  base: number,
  panelTop: number,
  protectedBottomDesignY: number,
  panelGap: number,
): BrandPlacement {
  const blockTop = h / 2 + (HERO.y - LOGIN_STAGE_HEIGHT / 2) * base;
  const blockBottom = h / 2 + (protectedBottomDesignY - LOGIN_STAGE_HEIGHT / 2) * base;
  const limit = panelTop - panelGap;
  const overflow = blockBottom - limit;
  if (overflow <= 0) return { scale: base, translateY: 0 };
  const maxShift = blockTop - 12;
  if (overflow <= maxShift) return { scale: base, translateY: -overflow };
  const protectedHeight = protectedBottomDesignY - HERO.y;
  const scale2 = Math.max(limit - 12, 0) / protectedHeight;
  const blockTop2 = h / 2 + (HERO.y - LOGIN_STAGE_HEIGHT / 2) * scale2;
  return { scale: scale2, translateY: 12 - blockTop2 };
}

export function brandPlacement(w: number, h: number, bottomReserve = 0): BrandPlacement {
  const { scale: base } = desktopScale(w, h);
  const { topY: panelTop } = panelPlacement(w, h, 1229, bottomReserve);
  const protectsWordmark = bottomReserve > 0;
  return brandPlacementForPanelTop(
    h,
    base,
    panelTop,
    protectsWordmark ? WORDMARK.inner.y + WORDMARK.inner.height : HERO.y + HERO.size,
    protectsWordmark ? 0 : 12,
  );
}

export function splashBrandPlacement(w: number, h: number): BrandPlacement {
  const { scale: base } = desktopScale(w, h);
  const splashPanelTop = h / 2 + (LOGIN_GROUP.yDefault - LOGIN_STAGE_HEIGHT / 2) * base;
  return brandPlacementForPanelTop(h, base, splashPanelTop, HERO.y + HERO.size, 12);
}
