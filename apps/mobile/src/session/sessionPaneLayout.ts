import { taskListResizeBounds, taskListWidth } from './taskListWidth';
import { safeWindowRect, windowDivision, type WindowGeometry } from '@/platform/windowGeometry';

export function sessionPaneLayout(g: WindowGeometry, requestedWidth: number | null = null) {
  const safe = safeWindowRect(g);
  const division = windowDivision(g);
  const splitAtFold = division?.axis === 'vertical' && division.first.width >= 240 && division.second.width >= 320;
  const android = process.env.EXPO_OS === 'android';
  const persistent = !!splitAtFold || (!division && g.regularWidth && safe.width >= (android ? 660 : 760) && safe.height >= 480);
  const available = safe.width - 400;
  const androidPortraitMinimum = android && safe.height >= safe.width ? 240 : undefined;
  const bounds = persistent && !splitAtFold
    ? taskListResizeBounds(android ? Math.floor(available) : available, androidPortraitMinimum)
    : null;
  const resizeBounds = bounds && bounds.min < bounds.max ? bounds : null;
  const sidebarWidth = splitAtFold ? division!.first.width : bounds
    ? taskListWidth(requestedWidth, bounds) : 0;
  const sidebarGap = splitAtFold ? division!.second.x - safe.x - sidebarWidth : 0;
  const pane = { ...safe, x: safe.x + sidebarWidth + sidebarGap, width: safe.width - sidebarWidth - sidebarGap };
  return { persistent, sidebarWidth, sidebarGap, detail: pane, resizeBounds };
}
