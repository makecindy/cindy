import { navigationChrome, spacing } from '@/theme/tokens';

export interface LayoutRect { x: number; y: number; width: number; height: number }
export interface ReservedRegion extends LayoutRect { kind: 'division' | 'occlusion' }
export interface WindowGeometry {
  width: number;
  height: number;
  insets: { top: number; right: number; bottom: number; left: number };
  regularWidth: boolean;
  regularHeight: boolean;
  barEdge: 'none' | 'left' | 'right';
  regions: ReservedRegion[];
  reservedRegionsSupported: boolean;
  keyboardOverlap?: number;
  systemGestureLeft?: number;
  windowControls?: LayoutRect;
}

const expandedPadWindowControlsReserve = { width: 126, height: 56 };

export function withPadWindowControls(g: WindowGeometry, screen: Pick<LayoutRect, 'width' | 'height'>): WindowGeometry {
  if (g.width <= 0 || g.height <= 0 || screen.width <= 0 || screen.height <= 0) return g;
  if (Math.abs(g.width - screen.width) < 1 && Math.abs(g.height - screen.height) < 1) return g;
  const controls = { x: 0, y: 0, ...expandedPadWindowControlsReserve };
  for (const region of g.regions) {
    if (region.kind !== 'occlusion' || region.x >= controls.width || region.y >= controls.height) continue;
    controls.width = Math.max(controls.width, region.x + region.width);
    controls.height = Math.max(controls.height, region.y + region.height);
  }
  return { ...g, windowControls: controls };
}

export function safeWindowRect(g: WindowGeometry): LayoutRect {
  return { x: g.insets.left, y: g.insets.top,
    width: Math.max(0, g.width - g.insets.left - g.insets.right),
    height: Math.max(0, g.height - g.insets.top - g.insets.bottom) };
}

export function bottomSheetRegion(g: WindowGeometry, region: LayoutRect): LayoutRect {
  const reachesSafeBottom = Math.abs(region.y + region.height - (g.height - g.insets.bottom)) < 1;
  return reachesSafeBottom ? { ...region, height: g.height - region.y } : region;
}

export function windowDivision(g: WindowGeometry): { axis: 'vertical' | 'horizontal'; first: LayoutRect; second: LayoutRect } | null {
  const safe = safeWindowRect(g);
  for (const r of g.regions) {
    if (r.kind !== 'division' || ![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width < 0 || r.height < 0) continue;
    const spanY = Math.min(r.y + r.height, safe.y + safe.height) - Math.max(r.y, safe.y);
    const spanX = Math.min(r.x + r.width, safe.x + safe.width) - Math.max(r.x, safe.x);
    if (r.height > 0 && spanY >= safe.height * 0.8 && r.x > safe.x && r.x + r.width < safe.x + safe.width) {
      return { axis: 'vertical', first: { ...safe, width: r.x - safe.x },
        second: { ...safe, x: r.x + r.width, width: safe.x + safe.width - r.x - r.width } };
    }
    if (r.width > 0 && spanX >= safe.width * 0.8 && r.y > safe.y && r.y + r.height < safe.y + safe.height) {
      return { axis: 'horizontal', first: { ...safe, height: r.y - safe.y },
        second: { ...safe, y: r.y + r.height, height: safe.y + safe.height - r.y - r.height } };
    }
  }
  return null;
}

export function controlRegion(g: WindowGeometry): LayoutRect {
  return avoidReservedRegions(windowDivision(g)?.second ?? safeWindowRect(g), g.regions.filter(r => r.kind === 'occlusion'));
}

export function avoidReservedRegions(initial: LayoutRect, regions: LayoutRect[]): LayoutRect {
  let area = initial;
  for (const r of regions) {
    if (![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0) continue;
    const right = area.x + area.width, bottom = area.y + area.height;
    if (r.x >= right || r.y >= bottom || r.x + r.width <= area.x || r.y + r.height <= area.y) continue;
    const candidates: LayoutRect[] = [
      { ...area, height: Math.max(0, r.y - area.y) },
      { ...area, y: r.y + r.height, height: Math.max(0, bottom - r.y - r.height) },
      { ...area, width: Math.max(0, r.x - area.x) },
      { ...area, x: r.x + r.width, width: Math.max(0, right - r.x - r.width) },
    ];
    area = candidates.sort((a, b) => b.width * b.height - a.width * a.height)[0]!;
  }
  return area;
}


export function keyboardControlRegion(g: WindowGeometry, keyboardBottom: number): LayoutRect {
  const bottom = g.height - Math.max(0, keyboardBottom);
  const clip = (r: LayoutRect) => ({ ...r, height: Math.max(0, Math.min(r.height, bottom - r.y)) });
  const controls = clip(controlRegion(g));
  const split = windowDivision(g);
  if (controls.height >= 140 || split?.axis !== 'horizontal') return controls;
  const upper = controlRegion({ ...g, insets: { ...g.insets, bottom: g.height - split.first.y - split.first.height },
    regions: g.regions.filter(r => r.kind !== 'division') });
  const alternative = clip(upper);
  return alternative.height > controls.height ? alternative : controls;
}

export function floatingTopRow(g: WindowGeometry, rowHeight: number): {
  top: number; left: number; right: number; sharedStatusRow: boolean;
} {
  const left = g.insets.left + spacing.md, right = g.insets.right + spacing.md;
  if (g.barEdge !== 'none') return { top: Math.max(g.insets.top, spacing.md), left, right, sharedStatusRow: false };
  const ordinary = { top: g.insets.top, left, right, sharedStatusRow: false };
  if (g.windowControls && g.insets.top < g.windowControls.height) {
    const clearLeft = Math.max(left, g.windowControls.width + spacing.sm);
    return g.width - clearLeft - right >= rowHeight * 6
      ? { ...ordinary, top: Math.max(spacing.sm, g.insets.top), left: clearLeft }
      : { ...ordinary, top: g.windowControls.height };
  }
  const status = trailingStatusRegions(g);
  const top = g.insets.top - rowHeight - spacing.md;
  if (!g.reservedRegionsSupported || !g.regularWidth || !status.length || top < spacing.md) return ordinary;
  const sharedRight = Math.max(right, g.width - Math.min(...status.map(r => r.x)) + spacing.sm);
  const row = { x: left, y: top, width: g.width - left - sharedRight, height: rowHeight };
  if (row.width < rowHeight * 5 || avoidReservedRegions(row, g.regions.filter(r => !status.includes(r))) !== row) return ordinary;
  return { top, left, right: sharedRight, sharedStatusRow: true };
}

function trailingStatusRegions(g: WindowGeometry): ReservedRegion[] {
  return g.regions.filter(r => r.kind === 'occlusion' && r.y === 0 && r.x > 0 && r.x + r.width >= g.width);
}

export function sharedStatusRowTrailingReserve(g: WindowGeometry, nativeHeaderHeight: number): number {
  if (!(nativeHeaderHeight > 0) || nativeHeaderHeight >= g.insets.top + navigationChrome.target) return 0;
  if (!g.reservedRegionsSupported || g.barEdge !== 'none') return 0;
  const status = trailingStatusRegions(g);
  if (!status.length) return 0;
  return Math.max(0, g.width - Math.min(...status.map(r => r.x)) + spacing.lg);
}

export function sharedStatusRowDrawerTop(nativeHeaderHeight: number, safeAreaTop: number): number | undefined {
  if (!(nativeHeaderHeight > 0) || nativeHeaderHeight >= safeAreaTop + navigationChrome.target) return undefined;
  return Math.max(0, nativeHeaderHeight - navigationChrome.target - spacing.md - spacing.lg);
}
