import fs from 'node:fs/promises';
import path from 'node:path';

import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { physicalWorktreeKey } from './resourceLock';
import { isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths';
import type { WorktreeMeta } from './types';

export interface DirectoryIdentityParts {
  dev: string;
  ino: string;
  birthtimeMs: number;
}

export function formatDirectoryIdentity(stat: {
  dev: number | bigint;
  ino: number | bigint;
  birthtimeMs: number;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

export function parseDirectoryIdentity(value: string): DirectoryIdentityParts | null {
  const parts = value.split(':');
  if (parts.length !== 3) return null;
  const [dev, ino, rawBirth] = parts;
  if (!dev || !ino || !rawBirth) return null;
  const birthtimeMs = Number(rawBirth);
  if (!Number.isFinite(birthtimeMs) || birthtimeMs <= 0) return null;
  return { dev, ino, birthtimeMs };
}

/**
 * Accept a changed `dev` component when APFS / external volumes reassign device IDs across
 * reboots, provided the directory still resides on the same volume as `baseRepo` with the
 * exact same non-zero inode and sub-millisecond birthtime.
 */
export async function isSameDirectoryIdentity(
  recorded: string,
  current: string,
  baseRepo: string,
): Promise<boolean> {
  if (recorded === current) return true;
  const prev = parseDirectoryIdentity(recorded);
  const next = parseDirectoryIdentity(current);
  if (!prev || !next) return false;
  if (prev.dev === next.dev) return false;
  if (prev.ino === '0' || prev.ino !== next.ino) return false;
  if (Math.abs(prev.birthtimeMs - next.birthtimeMs) >= 1) return false;
  try {
    const baseStat = await fs.stat(baseRepo);
    return String(baseStat.dev) === next.dev;
  } catch {
    return false;
  }
}

export async function assertManagedResourcePath(meta: WorktreeMeta, registeredPaths: string[]): Promise<void> {
  await assertManagedResourceLocation(meta, registeredPaths);
  const stat = await fs.lstat(meta.path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('redirected worktree directory');
  await assertAbsent(path.join(meta.path, '.worktree-keep'));
}

export async function assertManagedResourceLocation(meta: WorktreeMeta, registeredPaths: string[]): Promise<void> {
  const resolved = path.resolve(meta.path);
  const parent = path.dirname(resolved);
  if (!isManagedWorktreeDirectoryName(path.basename(parent))
    || path.dirname(parent) !== path.resolve(meta.baseRepo)
    || !registeredPaths.some((value) => path.resolve(value) === resolved)) throw new Error('unmanaged worktree path');
  const realParent = await physicalWorktreeKey(path.dirname(meta.path));
  const expectedParent = path.join(await physicalWorktreeKey(meta.baseRepo), path.basename(path.dirname(meta.path)));
  if (realParent !== expectedParent) throw new Error('redirected worktree parent');
}

async function assertAbsent(file: string): Promise<void> {
  try { await fs.lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('worktree is locked or explicitly kept');
}

/** A `.git` file whose metadata directory was already deleted cannot answer Git queries. */
export async function gitMetadataUsable(worktreePath: string): Promise<boolean> {
  const link = path.join(worktreePath, '.git');
  let stat;
  try { stat = await fs.lstat(link); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  // Anything but a regular gitfile goes through the identity check, which rejects it.
  if (!stat.isFile()) return true;
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(link, 'utf8'));
  if (!match) return true;
  try {
    await fs.stat(path.resolve(worktreePath, match[1]));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** A regular .git link must resolve to this worktree in the expected repository. */
export async function assertWorktreeGitIdentity(meta: WorktreeMeta): Promise<void> {
  const link = await fs.lstat(path.join(meta.path, '.git'));
  if (!link.isFile() || link.isSymbolicLink()) throw new Error('missing worktree Git link');
  const { stdout: root } = await gitExec(['rev-parse', '--show-toplevel'], meta.path);
  if (await physicalWorktreeKey(root.trim()) !== await physicalWorktreeKey(meta.path)) throw new Error('Git root mismatch');
  const args = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const { stdout: common } = await gitExec(args, meta.path);
  const { stdout: baseCommon } = await gitExec(args, meta.baseRepo);
  if (!common.trim() || !baseCommon.trim()
    || await physicalWorktreeKey(common.trim()) !== await physicalWorktreeKey(baseCommon.trim())) {
    throw new Error('Git repository mismatch');
  }
  const { stdout: gitDir } = await gitExec(['rev-parse', '--path-format=absolute', '--git-dir'], meta.path);
  const metadataRoot = path.join(await physicalWorktreeKey(common.trim()), 'worktrees');
  if (path.dirname(await physicalWorktreeKey(gitDir.trim())) !== metadataRoot) throw new Error('Git worktree metadata mismatch');
  for (const name of ['locked', 'index.lock', 'HEAD.lock']) await assertAbsent(path.join(gitDir.trim(), name));
  // A parent snapshot preserves gitlink OIDs, not the submodule's objects/index.
  // worktree remove --force deletes modules/ too, including child-only commits.
  await assertAbsent(path.join(gitDir.trim(), 'modules'));
  const { stdout: entries } = await gitExec(['ls-files', '--stage', '-z'], meta.path, { maxBuffer: GIT_LISTING_MAX_BUFFER });
  if (entries.split('\0').some((entry) => entry.startsWith('160000 '))) {
    throw new Error('submodule recovery is not supported; preserving worktree');
  }
}
