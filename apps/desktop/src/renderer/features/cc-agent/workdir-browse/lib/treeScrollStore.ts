import { TREE_LIST_PADDING, TREE_ROW_PITCH, treeRowKey, type TreeRow } from './treeRows';

export interface TreeScrollAnchor {
  rowKey: string;
  offset: number;
}

export function makeTreeScrollScope(viewport: string, storeKey: string): string {
  return `${viewport}\u0000${storeKey}`;
}

const MAX_SCOPES = 128;

const anchors = new Map<string, TreeScrollAnchor>();

export function saveTreeScrollAnchor(scope: string, anchor: TreeScrollAnchor): void {
  anchors.delete(scope);
  anchors.set(scope, anchor);
  while (anchors.size > MAX_SCOPES) {
    const oldest = anchors.keys().next().value;
    if (oldest === undefined) break;
    anchors.delete(oldest);
  }
}

export function loadTreeScrollAnchor(scope: string): TreeScrollAnchor | null {
  return anchors.get(scope) ?? null;
}

export function _resetTreeScrollAnchorsForTests(): void {
  anchors.clear();
}

export function computeTreeScrollAnchor(
  rows: readonly TreeRow[],
  scrollTop: number,
): TreeScrollAnchor | null {
  if (rows.length === 0) return null;
  const offsetInList = Math.max(0, scrollTop - TREE_LIST_PADDING);
  const index = Math.min(rows.length - 1, Math.floor(offsetInList / TREE_ROW_PITCH));
  const row = rows[index];
  if (!row) return null;
  return {
    rowKey: treeRowKey(row),
    offset: Math.min(offsetInList - index * TREE_ROW_PITCH, TREE_ROW_PITCH - 1),
  };
}

export function computeTreeRestoreScrollTop(
  rows: readonly TreeRow[],
  anchor: TreeScrollAnchor,
): number | null {
  const index = rows.findIndex((row) => treeRowKey(row) === anchor.rowKey);
  if (index < 0) return null;
  return TREE_LIST_PADDING + index * TREE_ROW_PITCH + anchor.offset;
}
