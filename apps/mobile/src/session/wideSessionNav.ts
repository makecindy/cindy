import { taskListDefaultWidth, taskListResizeBounds, taskListWidth } from './taskListWidth';

const DRAWER_MIN_SCRIM = 96;

export interface WideSessionNavLayoutInput {
  windowWidth?: number;
  windowHeight?: number;
  preferredWidth?: number | null;
  trailingReserve?: number;
  platform?: string;
  iosPad?: boolean;
}

export interface WideSessionNavLayout {
  enabled: boolean;
  drawerWidth: number;
  resizeBounds: { min: number; max: number } | null;
}

export function buildWideSessionNavLayout(
  input: WideSessionNavLayoutInput,
): WideSessionNavLayout {
  const windowWidth = normalizeDimension(input.windowWidth);
  const enabled = windowWidth >= 600;
  if (!enabled) return { drawerWidth: 0, enabled, resizeBounds: null };
  const reserve = Math.max(DRAWER_MIN_SCRIM, normalizeDimension(input.trailingReserve));
  const resizeBounds = taskListResizeBounds(windowWidth - reserve);
  return {
    drawerWidth: taskListWidth(input.preferredWidth, resizeBounds, taskListDefaultWidth(windowWidth)),
    enabled,
    resizeBounds,
  };
}

function normalizeDimension(value: number | undefined): number {
  return Number.isFinite(value) && value !== undefined && value > 0 ? value : 0;
}
