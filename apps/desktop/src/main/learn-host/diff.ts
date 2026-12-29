import fs from 'node:fs';
import path from 'node:path';

import type { FileChange } from '../skillhub/snapshot';
import { isExcludedProposalPath } from './stagingValidation.pure';

export async function learnEntry(dir: string) {
  try {
    return await fs.promises.lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function inspectSharedSkill(dir: string) {
  const stat = await learnEntry(dir);
  if (!stat || stat.isDirectory()) return stat;
  if (stat.isSymbolicLink()) {
    const claude = path.resolve(dir, '../../../.claude/skills', path.basename(dir));
    if ((await learnEntry(claude))?.isDirectory()
      && await fs.promises.realpath(dir) === await fs.promises.realpath(claude)) return stat;
  }
  throw new Error('shared skill must be a directory or a verified Claude projection');
}

export async function isLearnDirectory(dir: string, shared = false): Promise<boolean> {
  const stat = shared ? await inspectSharedSkill(dir) : await learnEntry(dir);
  return stat?.isDirectory() ?? false;
}

async function excludedOldSideRemoval(oldDir: string, rel: string): Promise<FileChange> {
  const oldPath = path.join(oldDir, rel.split('/').join(path.sep));
  const oldStat = await fs.promises.lstat(oldPath);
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
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(oldDir, full).split(path.sep).join('/');
      if (isExcludedProposalPath(rel)) {
        removals.push(await excludedOldSideRemoval(oldDir, rel));
        continue;
      }
      if (e.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!e.isFile()) {
        removals.push(await excludedOldSideRemoval(oldDir, rel));
      }
    }
  }
  await walk(oldDir);
  removals.sort((a, b) => a.path.localeCompare(b.path));
  return removals;
}
