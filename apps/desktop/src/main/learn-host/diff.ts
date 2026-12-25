import fs from 'node:fs';
import path from 'node:path';

import type { FileChange } from '../skillhub/snapshot';
import { isExcludedProposalPath } from './stagingValidation.pure';

async function excludedOldSideRemoval(oldDir: string, rel: string): Promise<FileChange | null> {
  const oldPath = path.join(oldDir, rel.split('/').join(path.sep));
  const oldStat = await fs.promises.lstat(oldPath).catch(() => null);
  if (!oldStat) return null;
  return {
    path: rel,
    kind: 'removed',
    isBinary: true,
    oldContent: '',
    newContent: '',
    oldSize: oldStat.size,
    newSize: 0,
  };
}

export async function computeExcludedOldSideRemovals(oldDir: string): Promise<FileChange[]> {
  const removals: FileChange[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(oldDir, full).split(path.sep).join('/');
      if (isExcludedProposalPath(rel)) {
        const removal = await excludedOldSideRemoval(oldDir, rel);
        if (removal) removals.push(removal);
        continue;
      }
      if (e.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!e.isFile()) {
        const removal = await excludedOldSideRemoval(oldDir, rel);
        if (removal) removals.push(removal);
      }
    }
  }
  await walk(oldDir);
  removals.sort((a, b) => a.path.localeCompare(b.path));
  return removals;
}
