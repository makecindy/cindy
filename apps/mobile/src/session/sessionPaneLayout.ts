import { taskListResizeBounds, taskListWidth } from './taskListWidth';
import { safeWindowRect, windowDivision, type WindowGeometry } from '@/platform/windowGeometry';

export function sessionPaneLayout(g: WindowGeometry, requestedWidth: number | null = null) {
  const safe = safeWindowRect(g);
  const division = windowDivision(g);
  const splitAtFold = division?.axis === 'vertical' && division.first.width >= 240 && division.second.width >= 320;
  const persistent = !!splitAtFold || (!division && g.regularWidth && safe.width >= 760 && safe.height >= 480);
  const resizeBounds = persistent && !splitAtFold ? taskListResizeBounds(safe.width - 400) : null;
  const sidebarWidth = splitAtFold ? division!.first.width : resizeBounds
    ? taskListWidth(requestedWidth, resizeBounds) : 0;
  const sidebarGap = splitAtFold ? division!.second.x - safe.x - sidebarWidth : 0;
  const pane = { ...safe, x: safe.x + sidebarWidth + sidebarGap, width: safe.width - sidebarWidth - sidebarGap };
  return { persistent, sidebarWidth, sidebarGap, detail: pane, resizeBounds };
}
