import { TASK_LIST_WIDTH, taskListResizeBounds, taskListWidth } from './taskListWidth';
import { safeWindowRect, windowDivision, type WindowGeometry } from '@/platform/windowGeometry';

export function sessionPaneLayout(g: WindowGeometry, requestedWidth: number | null = null) {
  const safe = safeWindowRect(g);
  const division = windowDivision(g);
  const splitAtFold = division?.axis === 'vertical' && division.first.width >= 240 && division.second.width >= 320;
  const persistent = !!splitAtFold || (!division && g.regularWidth && safe.width >= 760 && safe.height >= 480);
  const hingeResize = splitAtFold && division ? hingeSafeResize(g, division.first.width) : null;
  const resizeBounds = hingeResize ?? (persistent && !splitAtFold ? taskListResizeBounds(safe.width - 400) : null);
  const sidebarWidth = resizeBounds
    ? (hingeResize ? hingeSidebarWidth(requestedWidth, resizeBounds, division!.first.width) : taskListWidth(requestedWidth, resizeBounds))
    : splitAtFold ? division!.first.width : 0;
  const sidebarGap = splitAtFold ? division!.second.x - safe.x - sidebarWidth : 0;
  const pane = { ...safe, x: safe.x + sidebarWidth + sidebarGap, width: safe.width - sidebarWidth - sidebarGap };
  return { persistent, sidebarWidth, sidebarGap, detail: pane, resizeBounds };
}

function hingeSafeResize(g: WindowGeometry, hingeEdge: number) {
  if (!g.reservedRegionsSupported || !Number.isFinite(hingeEdge)) return null;
  const limit = Math.floor(hingeEdge);
  if (limit <= TASK_LIST_WIDTH.min) return null;
  return { min: TASK_LIST_WIDTH.min, max: limit };
}

function hingeSidebarWidth(preferred: number | null | undefined, bounds: { min: number; max: number }, hingeEdge: number) {
  if (typeof preferred !== 'number' || !Number.isFinite(preferred) || preferred >= hingeEdge) return bounds.max;
  return taskListWidth(preferred, bounds);
}
