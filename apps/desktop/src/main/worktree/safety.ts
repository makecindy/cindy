import path from 'node:path';
import fs from 'node:fs';
import { isPairedWorkspace } from '../workspace-handoff.js';
import { MANAGED_WORKTREE_DIR_NAMES } from '../../shared/managedWorktreePaths';

export const WORKTREE_KEEP_SENTINEL = '.worktree-keep';

export function hasKeepSentinel(worktreePath: string): boolean {
  try {
    fs.statSync(path.join(worktreePath, WORKTREE_KEEP_SENTINEL));
    return true;
  } catch {
    return isPairedWorkspace(worktreePath);
  }
}

export function isManagedWorktreePath(
  targetPath: string,
  baseRepo: string,
  knownPathsInStore: readonly string[],
): boolean {
  let normalized: string;
  let normalizedBase: string;
  try {
    normalized = path.resolve(targetPath);
    normalizedBase = path.resolve(baseRepo);
  } catch {
    return false;
  }

  const isUnderManagedParent = MANAGED_WORKTREE_DIR_NAMES.some((directoryName) => {
    const expectedParent = path.join(normalizedBase, directoryName) + path.sep;
    return normalized.startsWith(expectedParent);
  });
  if (!isUnderManagedParent) return false;

  const knownNormalized = knownPathsInStore.map((p) => {
    try {
      return path.resolve(p);
    } catch {
      return p;
    }
  });
  if (!knownNormalized.includes(normalized)) return false;

  try {
    const stat = fs.lstatSync(normalized);
    if (stat.isSymbolicLink()) return false;
  } catch {
    return false;
  }

  return true;
}
