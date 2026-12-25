export const SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT = 5;
export const SESSION_LIST_COLLAPSE_RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface SessionListCollapseViewInput<T> {
  entries: readonly T[];
  minVisibleCount?: number;
  showAll: boolean;
  disableCollapse: boolean;
  isFiltering: boolean;
  isActiveEntry: (entry: T) => boolean;
  hasAttentionEntry: (entry: T) => boolean;
  nowMs?: number;
  recentWindowMs?: number;
  getActivityMs?: (entry: T) => number;
}

export interface SessionListCollapseView<T> {
  visibleEntries: readonly T[];
  isOverflowing: boolean;
  totalCount: number;
  hiddenCount: number;
}

export function getSessionListCollapseView<T>({
  entries,
  minVisibleCount = SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT,
  recentWindowMs = SESSION_LIST_COLLAPSE_RECENT_WINDOW_MS,
  nowMs,
  getActivityMs,
  showAll,
  disableCollapse,
  isFiltering,
  isActiveEntry,
  hasAttentionEntry,
}: SessionListCollapseViewInput<T>): SessionListCollapseView<T> {
  const totalCount = entries.length;
  const allVisible = {
    visibleEntries: entries,
    isOverflowing: false,
    totalCount,
    hiddenCount: 0,
  };

  if (showAll || disableCollapse || isFiltering) return allVisible;

  const visibleHeadCount = Math.max(0, Math.round(minVisibleCount));
  const recentSinceMs =
    getActivityMs && typeof nowMs === 'number' && Number.isFinite(nowMs)
      ? nowMs - Math.max(0, recentWindowMs)
      : Infinity;
  const isEntryVisible = (entry: T, index: number): boolean =>
    index < visibleHeadCount ||
    (getActivityMs ? getActivityMs(entry) >= recentSinceMs : false) ||
    hasAttentionEntry(entry);

  const activeInCollapsedRegion = entries.some(
    (entry, index) => isActiveEntry(entry) && !isEntryVisible(entry, index),
  );
  if (activeInCollapsedRegion) return allVisible;

  const visibleEntries = entries.filter(isEntryVisible);
  const hiddenCount = totalCount - visibleEntries.length;

  return {
    visibleEntries,
    isOverflowing: hiddenCount > 0,
    totalCount,
    hiddenCount,
  };
}
