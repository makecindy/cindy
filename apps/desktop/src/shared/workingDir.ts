import { collapseWorktreeDirForGrouping } from '@cindy/maker-shared/worktree-paths';

import { getManagedWorktreeBasePath } from './managedWorktreePaths';

export function normalizeWorkingDirForStorage(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const path = String(raw);
  if (path.trim() === '') return null;

  const withoutLongPathPrefix = stripWindowsLongPathPrefix(path);
  const outNeedsWindowsSeparatorRewrite =
    isWindowsPathLike(path) || isWindowsPathLike(withoutLongPathPrefix);
  let out = outNeedsWindowsSeparatorRewrite
    ? withoutLongPathPrefix.replace(/\\/g, '/')
    : withoutLongPathPrefix;
  while (out.length > 1 && out.endsWith('/')) {
    if (/^[A-Za-z]:\/$/.test(out)) break;
    out = out.slice(0, -1);
  }
  return out;
}

export function workingDirComparisonKey(
  raw: string | null | undefined,
  options: { windows?: boolean } = {},
): string | null {
  const normalized = normalizeWorkingDirForStorage(raw);
  if (normalized === null) return null;
  const windows =
    options.windows ?? (typeof process !== 'undefined' && process.platform === 'win32');
  return windows && isWindowsPathLike(normalized) ? normalized.toLowerCase() : normalized;
}

export function workingDirEquals(
  left: string | null | undefined,
  right: string | null | undefined,
  options: { windows?: boolean } = {},
): boolean {
  const a = workingDirComparisonKey(left, options);
  const b = workingDirComparisonKey(right, options);
  return a !== null && b !== null && a === b;
}

export function normalizeWorkingDirForProjectSettings(
  raw: string | null | undefined,
): string | null {
  const out = normalizeWorkingDirForStorage(raw);
  if (out == null) return null;
  return getManagedWorktreeBasePath(out) ?? out;
}

const groupedDirectories = new Map<string, string | null>();
const maxGroupedDirectories = 4096;

export function normalizeWorkingDirForGrouping(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const path = String(raw);
  const cached = groupedDirectories.get(path);
  if (cached !== undefined) return cached;
  const out = normalizeWorkingDirForProjectSettings(path);
  const grouped = out == null ? null : collapseWorktreeDirForGrouping(out);
  if (path.length <= 1024) {
    if (groupedDirectories.size >= maxGroupedDirectories) {
      const oldestKey = groupedDirectories.keys().next().value;
      if (oldestKey !== undefined) groupedDirectories.delete(oldestKey);
    }
    groupedDirectories.set(path, grouped);
  }
  return grouped;
}

export function normalizeWorkingDirForComparison(raw: string | null | undefined): string | null {
  const collapsed = normalizeWorkingDirForGrouping(raw);
  return collapsed && isWindowsPathLike(collapsed) ? collapsed.toLowerCase() : collapsed;
}

export function stripWindowsLongPathPrefix(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice('\\\\?\\UNC\\'.length)}`;
  if (p.startsWith('\\\\?\\')) return p.slice('\\\\?\\'.length);
  return p;
}

export function isWindowsPathLike(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\') || p.startsWith('//');
}
