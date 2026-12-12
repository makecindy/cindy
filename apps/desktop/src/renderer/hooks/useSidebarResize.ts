import { useHorizontalResize } from './useHorizontalResize';

const SIDEBAR_WIDTH_KEY = 'sidebar-width';
const DEFAULT_WIDTH = 260;
const MIN_WIDTH = 180;
const MAX_WIDTH = 480;
const RAIL_THRESHOLD = 120;
const RAIL_WIDTH = 78;
const TWO_COL_SNAP_WIDTH = 272;

export interface SidebarResizeRailOptions {
  railMode: boolean;
  onRailModeChange: (on: boolean) => void;
}

export function useSidebarResize(railOpts?: SidebarResizeRailOptions, cardMode = false) {
  return useHorizontalResize({
    storageKey: SIDEBAR_WIDTH_KEY,
    defaultWidth: DEFAULT_WIDTH,
    minWidth: MIN_WIDTH,
    maxWidth: MAX_WIDTH,
    rail: railOpts
      ? {
          active: railOpts.railMode,
          threshold: RAIL_THRESHOLD,
          railWidth: RAIL_WIDTH,
          onChange: railOpts.onRailModeChange,
        }
      : undefined,
    snapPoints: cardMode ? [TWO_COL_SNAP_WIDTH] : undefined,
  });
}
