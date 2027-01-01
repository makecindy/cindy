export const TASK_LIST_WIDTH = { min: 240, max: 420, default: 400, compactDefault: 280 } as const;
export const COMPACT_SIDEBAR_MAX_WIDTH = 900;
export const SIDEBAR_COLLAPSE_THRESHOLD = 160;

export function taskListResizeBounds(available: number, minimum: number = TASK_LIST_WIDTH.min) {
  const max = Math.max(0, Math.min(TASK_LIST_WIDTH.max, available));
  return { min: Math.min(minimum, max), max };
}

export function taskListDefaultWidth(viewportWidth?: number) {
  return typeof viewportWidth === 'number' && Number.isFinite(viewportWidth)
    && viewportWidth > 0 && viewportWidth <= COMPACT_SIDEBAR_MAX_WIDTH
    ? TASK_LIST_WIDTH.compactDefault
    : TASK_LIST_WIDTH.default;
}

export function taskListWidth(
  preferred: number | null | undefined,
  bounds: { min: number; max: number },
  fallback: number = TASK_LIST_WIDTH.default,
) {
  const requested = typeof preferred === 'number' && Number.isFinite(preferred) ? preferred : fallback;
  return Math.round(Math.max(bounds.min, Math.min(bounds.max, requested)));
}
