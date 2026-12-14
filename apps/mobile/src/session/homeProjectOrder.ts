import { reconcileManualProjectOrder } from '@cindy/maker-shared/project-order-sync';

export type HomeProjectOrder = 'activity' | 'custom';

export function normalizeProjectKey(value: string): string {
  return value.trim();
}

export function normalizeProjectKeyList(values: readonly string[]): string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const key = normalizeProjectKey(value);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    next.push(key);
  }
  return next;
}

export function normalizeManualProjectOrder(
  prev: readonly string[],
  activeKeys: readonly string[],
): string[] {
  return reconcileManualProjectOrder(prev, activeKeys);
}

export function mergeVisibleReorder(
  currentFullOrder: readonly string[],
  visibleNewOrder: readonly string[],
): string[] {
  const visibleSet = new Set(visibleNewOrder);
  const queue = [...visibleNewOrder];
  const result: string[] = [];
  for (const id of currentFullOrder) {
    if (visibleSet.has(id)) {
      result.push(queue.length > 0 ? (queue.shift() as string) : id);
    } else {
      result.push(id);
    }
  }
  for (const id of queue) result.push(id);
  return result;
}

export function snapshotManualProjectOrder(
  visualVisibleKeys: readonly string[],
  baselineKeys: readonly string[],
): string[] {
  const fullOrder = normalizeManualProjectOrder([], baselineKeys);
  return mergeVisibleReorder(fullOrder, visualVisibleKeys);
}

export function reorderVisibleProjectToIndex(
  currentFullOrder: readonly string[],
  visibleKeys: readonly string[],
  sourceKey: string,
  targetIndex: number,
): string[] | null {
  const visible = normalizeProjectKeyList(visibleKeys);
  const from = visible.indexOf(sourceKey);
  if (from < 0) return null;
  const to = Math.max(0, Math.min(visible.length - 1, Math.round(targetIndex)));
  if (from === to) return null;
  const nextVisible = visible.slice();
  nextVisible.splice(from, 1);
  nextVisible.splice(to, 0, sourceKey);
  const fullOrder = normalizeManualProjectOrder(currentFullOrder, [
    ...currentFullOrder,
    ...visible,
  ]);
  return mergeVisibleReorder(fullOrder, nextVisible);
}

export function moveVisibleProjectOrder(
  currentFullOrder: readonly string[],
  visibleKeys: readonly string[],
  sourceKey: string,
  direction: -1 | 1,
): string[] | null {
  const visible = normalizeProjectKeyList(visibleKeys);
  const index = visible.indexOf(sourceKey);
  if (index < 0) return null;
  const nextIndex = index + direction;
  if (nextIndex < 0 || nextIndex >= visible.length) return null;
  return reorderVisibleProjectToIndex(currentFullOrder, visible, sourceKey, nextIndex);
}

export function reorderVisibleProjectByDropIndex(
  currentFullOrder: readonly string[],
  visibleKeys: readonly string[],
  sourceKey: string,
  dropIndex: number,
): string[] | null {
  const visible = normalizeProjectKeyList(visibleKeys);
  const from = visible.indexOf(sourceKey);
  if (from < 0) return null;
  const remaining = visible.filter((key) => key !== sourceKey);
  const to = Math.max(0, Math.min(remaining.length, Math.round(dropIndex)));
  const nextVisible = remaining.slice();
  nextVisible.splice(to, 0, sourceKey);
  if (nextVisible.every((key, index) => key === visible[index])) return null;
  const fullOrder = normalizeManualProjectOrder(currentFullOrder, [
    ...currentFullOrder,
    ...visible,
  ]);
  return mergeVisibleReorder(fullOrder, nextVisible);
}

export function resolveVirtualizedDropIndex(
  visibleKeys: readonly string[],
  mountedKeysByY: readonly string[],
  sourceKey: string,
  mountedDropIndex: number,
): number | null {
  const visible = normalizeProjectKeyList(visibleKeys);
  const mounted = normalizeProjectKeyList(mountedKeysByY).filter((key) => visible.includes(key));
  if (!mounted.includes(sourceKey)) return null;
  const fullRemaining = visible.filter((key) => key !== sourceKey);
  if (mounted.length === visible.length) {
    return Math.max(0, Math.min(fullRemaining.length, Math.round(mountedDropIndex)));
  }
  const mountedRemaining = mounted.filter((key) => key !== sourceKey);
  if (mountedRemaining.length === 0) return null;
  const clamped = Math.max(0, Math.min(mountedRemaining.length, Math.round(mountedDropIndex)));
  if (clamped >= mountedRemaining.length) {
    const lastKey = mountedRemaining[mountedRemaining.length - 1];
    const idx = fullRemaining.indexOf(lastKey);
    return idx < 0 ? null : idx + 1;
  }
  const targetKey = mountedRemaining[clamped];
  const idx = fullRemaining.indexOf(targetKey);
  return idx < 0 ? null : idx;
}

export function projectDropIndexFromY(
  layouts: readonly { height: number; y: number }[],
  y: number,
): number {
  if (layouts.length === 0) return 0;
  for (let i = 0; i < layouts.length; i += 1) {
    if (y < layouts[i].y + layouts[i].height / 2) return i;
  }
  return layouts.length;
}

export interface HomeDisplayOrder {
  scope: string;
  keys: string[];
}

export function normalizeHomeDisplayOrder(value: unknown): HomeDisplayOrder | null {
  if (!value || typeof value !== 'object') return null;
  const { scope, keys } = value as Partial<HomeDisplayOrder>;
  if (typeof scope !== 'string' || scope.length > 16384 || !Array.isArray(keys)) return null;
  if (keys.length > 1000 || keys.some(key => typeof key !== 'string' || key.length > 8192)) return null;
  if (JSON.stringify({ scope, keys }).length > 32768) return null;
  return { scope, keys: [...new Set(keys)] };
}
