import type { DirEntry } from '../hooks/useFileTree';

export const TREE_ROW_PITCH = 29;

export const TREE_LIST_PADDING = 8;

export interface PendingCreate {
  kind: 'file' | 'folder';
  parentRel: string;
}

interface TreeEntryRow {
  kind: 'entry';
  entry: DirEntry;
  depth: number;
}

interface TreePendingRow {
  kind: 'pending';
  pending: PendingCreate;
  depth: number;
}

export type TreeRow = TreeEntryRow | TreePendingRow;

export function flattenTree(
  entries: ReadonlyMap<string, readonly DirEntry[]>,
  expanded: ReadonlySet<string>,
  pending: PendingCreate | null | undefined,
): TreeRow[] {
  const out: TreeRow[] = [];
  const root = entries.get('') ?? [];

  if (pending && pending.parentRel === '') {
    out.push({ kind: 'pending', pending, depth: 0 });
  }

  const visit = (list: readonly DirEntry[], depth: number) => {
    for (const entry of list) {
      out.push({ kind: 'entry', entry, depth });
      if (entry.type === 'directory') {
        if (pending && pending.parentRel === entry.relPath) {
          out.push({ kind: 'pending', pending, depth: depth + 1 });
        }
        if (expanded.has(entry.relPath)) {
          const children = entries.get(entry.relPath);
          if (children) visit(children, depth + 1);
        }
      }
    }
  };
  visit(root, 0);
  return out;
}

export function treeRowKey(row: TreeRow): string {
  if (row.kind === 'pending') {
    return `__pending__:${row.pending.parentRel}:${row.pending.kind}`;
  }
  return row.entry.relPath;
}
