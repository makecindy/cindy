import { isWorkdirRoot, toWorkdirRel } from '@/../shared/workdirPath';
import type {
  DiffChangeKind,
  FileDiff,
  ReviewData,
  ReviewDiffSummaryEntry,
} from '@/lib/gitReview.types';
import type { ChangeSelection, ChangeSource } from './changesParams';

export type ChangeRowStatus = DiffChangeKind | 'unmerged';

export type ChangeStatusTone = 'modified' | 'added' | 'deleted' | 'neutral';

export interface ChangeRow {
  key: string;
  source: ChangeSource;
  path: string;
  oldPath: string | null;
  status: ChangeRowStatus;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface ChangeGroups {
  unstaged: ChangeRow[];
  staged: ChangeRow[];
}

export type ChangeListEntry =
  | { type: 'group'; key: string; source: ChangeSource; count: number }
  | { type: 'row'; key: string; row: ChangeRow };

export const CHANGE_SOURCE_ORDER: readonly ChangeSource[] = ['unstaged', 'staged'];

export const CHANGE_STATUS_LETTER: Readonly<Record<ChangeRowStatus, string>> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  typechange: 'T',
  untracked: 'U',
  unmerged: '!',
  unknown: '?',
};

function buildRow(
  source: ChangeSource,
  path: string,
  oldPath: string | null,
  status: DiffChangeKind,
  additions: number,
  deletions: number,
  isBinary: boolean,
  unmerged: ReadonlySet<string>,
): ChangeRow {
  return {
    key: `${source}:${path}`,
    source,
    path,
    oldPath,
    status: unmerged.has(path) ? 'unmerged' : status,
    additions,
    deletions,
    isBinary,
  };
}

function toChangeSource(source: FileDiff['source']): ChangeSource {
  return source === 'staged' ? 'staged' : 'unstaged';
}

export function changeStatusLetter(status: ChangeRowStatus): string {
  return CHANGE_STATUS_LETTER[status] ?? CHANGE_STATUS_LETTER.unknown;
}

export function changeStatusTone(status: ChangeRowStatus): ChangeStatusTone {
  if (status === 'modified') return 'modified';
  if (status === 'added' || status === 'untracked') return 'added';
  if (status === 'deleted' || status === 'unmerged') return 'deleted';
  return 'neutral';
}

export function buildChangeGroups(data: ReviewData): ChangeGroups {
  const unmerged = new Set(
    (data.status?.files ?? []).filter((file) => file.isUnmerged).map((file) => file.path),
  );
  const fromDiffs = (diffs: readonly FileDiff[]) =>
    diffs.map((diff) =>
      buildRow(
        toChangeSource(diff.source),
        diff.path,
        diff.oldPath,
        diff.status,
        diff.additions,
        diff.deletions,
        diff.isBinary,
        unmerged,
      ),
    );
  const fromSummary = (entries: readonly ReviewDiffSummaryEntry[]) =>
    entries.map((entry) =>
      buildRow(
        toChangeSource(entry.source),
        entry.path,
        entry.oldPath,
        entry.status,
        entry.additions,
        entry.deletions,
        entry.isBinary,
        unmerged,
      ),
    );
  const byPath = (a: ChangeRow, b: ChangeRow) => a.path.localeCompare(b.path);
  const capped = data.diffs.capped;
  return {
    unstaged: (capped?.unstaged ? fromSummary(capped.unstaged.files) : fromDiffs(data.diffs.unstaged)).sort(
      byPath,
    ),
    staged: (capped?.staged ? fromSummary(capped.staged.files) : fromDiffs(data.diffs.staged)).sort(byPath),
  };
}

export function countChangeRows(groups: ChangeGroups): number {
  return groups.unstaged.length + groups.staged.length;
}

export function filterChangeRows(rows: readonly ChangeRow[], query: string): ChangeRow[] {
  const needle = query.trim().toLowerCase().normalize('NFC');
  if (!needle) return [...rows];
  return rows.filter(
    (row) =>
      row.path.toLowerCase().normalize('NFC').includes(needle) ||
      (row.oldPath !== null && row.oldPath.toLowerCase().normalize('NFC').includes(needle)),
  );
}

export function buildChangeListEntries(
  groups: ChangeGroups,
  collapsed: ReadonlySet<ChangeSource>,
): ChangeListEntry[] {
  const entries: ChangeListEntry[] = [];
  for (const source of CHANGE_SOURCE_ORDER) {
    const rows = groups[source];
    if (rows.length === 0) continue;
    entries.push({ type: 'group', key: changeGroupKey(source), source, count: rows.length });
    if (collapsed.has(source)) continue;
    for (const row of rows) entries.push({ type: 'row', key: row.key, row });
  }
  return entries;
}

export function findChangeRow(
  groups: ChangeGroups,
  selection: ChangeSelection | null,
): ChangeRow | null {
  if (!selection) return null;
  return groups[selection.source].find((row) => row.path === selection.path) ?? null;
}

export function changeGroupKey(source: ChangeSource): string {
  return `group:${source}`;
}

export function stepChangeEntryKey(
  entries: readonly ChangeListEntry[],
  currentKey: string | null,
  step: 1 | -1,
): string | null {
  if (entries.length === 0) return null;
  const index = currentKey ? entries.findIndex((entry) => entry.key === currentKey) : -1;
  if (index === -1) return entries[step === 1 ? 0 : entries.length - 1]?.key ?? null;
  return entries[Math.min(entries.length - 1, Math.max(0, index + step))]?.key ?? null;
}

export function driftedScopeDir(scope: ReviewData['scope']): string | null {
  if (scope.source !== 'telemetry' || !scope.workingDir || !scope.workdir) return null;
  if (isWorkdirRoot(scope.workingDir, scope.workdir) || toWorkdirRel(scope.workingDir, scope.workdir) !== null) {
    return null;
  }
  return scope.workdir;
}

export function splitChangePath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return { name: path, dir: '' };
  return { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}
