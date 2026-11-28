import { taskListResizeBounds, taskListWidth } from './taskListWidth';
import { safeWindowRect, windowCrease, windowDivision, type WindowGeometry, type WindowSplit } from '@/platform/windowGeometry';

/** Narrowest task list and conversation either side of a fold or crease. */
const FOLD_PANE_MIN = { list: 240, detail: 320 } as const;
const fitsFold = (split: WindowSplit | null): split is WindowSplit => split?.axis === 'vertical'
  && split.first.width >= FOLD_PANE_MIN.list && split.second.width >= FOLD_PANE_MIN.detail;

/** Navigation consumes space only when the remaining conversation is comfortably usable. */
export function sessionPaneLayout(g: WindowGeometry, requestedWidth: number | null = null) {
  const safe = safeWindowRect(g);
  const division = windowDivision(g);
  const splitAtFold = fitsFold(division);
  // A flat Android crease reserves nothing: it only places the default column edge.
  // A horizontal crease (outer display, rotated) never stacks the panes.
  const crease = division ? null : windowCrease(g);
  const creaseSplit = fitsFold(crease) ? crease : null;
  const persistent = splitAtFold || !!creaseSplit
    || (!division && g.regularWidth && safe.width >= 760 && safe.height >= 480);
  // An actual reserved hinge cannot move. Flat windows can trade space between
  // the list and conversation without losing either pane's usable minimum.
  const flatBounds = persistent && !splitAtFold ? taskListResizeBounds(safe.width - 400) : null;
  const creaseLine = creaseSplit
    ? (creaseSplit.first.x + creaseSplit.first.width + creaseSplit.second.x) / 2 - safe.x : null;
  // The crease position stays reachable when it lies outside the ordinary drag range.
  const resizeBounds = flatBounds && creaseLine !== null
    ? { min: Math.min(flatBounds.min, creaseLine), max: Math.max(flatBounds.max, creaseLine) } : flatBounds;
  const sidebarWidth = splitAtFold ? division!.first.width
    : creaseLine !== null && requestedWidth === null ? creaseLine
    : resizeBounds ? taskListWidth(requestedWidth, resizeBounds) : 0;
  const sidebarGap = splitAtFold ? division!.second.x - safe.x - sidebarWidth : 0;
  const pane = { ...safe, x: safe.x + sidebarWidth + sidebarGap, width: safe.width - sidebarWidth - sidebarGap };
  return { persistent, sidebarWidth, sidebarGap, detail: pane, resizeBounds };
}
