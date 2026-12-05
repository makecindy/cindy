import type { window } from '@kit.ArkUI';

export interface DrawerInsets {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function occupied(rect: window.Rect): boolean {
  return rect.width > 0 && rect.height > 0;
}

// WindowKit returns window-local pixels. A cutout can start a few pixels in
// from an edge, and the system bar and cutout can cover the same space.
export function homeDrawerInsets(areas: window.AvoidArea[], width: number, height: number, pixelsPerVp: number): DrawerInsets {
  let left = 0, top = 0, right = 0, bottom = 0;
  for (const area of areas) {
    if (occupied(area.leftRect)) left = Math.max(left, area.leftRect.left + area.leftRect.width);
    if (occupied(area.topRect)) top = Math.max(top, area.topRect.top + area.topRect.height);
    if (occupied(area.rightRect)) right = Math.max(right, width - area.rightRect.left);
    if (occupied(area.bottomRect)) bottom = Math.max(bottom, height - area.bottomRect.top);
  }
  return {
    left: Math.min(left, width) / pixelsPerVp, top: Math.min(top, height) / pixelsPerVp,
    right: Math.min(right, width) / pixelsPerVp, bottom: Math.min(bottom, height) / pixelsPerVp
  };
}
