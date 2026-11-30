import fs from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';

import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { physicalWorktreeKey } from './resourceLock';
import { isManagedWorktreeDirectoryName } from '../../shared/managedWorktreePaths';
import type { WorktreeMeta } from './types';

interface DirectoryIdentityParts {
  dev: bigint;
  ino: bigint;
  birthtimeMs: number;
  birthtimeNs?: bigint;
}

const maxSafeId = BigInt(Number.MAX_SAFE_INTEGER);
const nsPerSecond = 1_000_000_000n;

function birthtimeMilliseconds(ns: bigint): number {
  // Use the same conversion as the old Node Stats, including fractional milliseconds.
  return Number(ns / nsPerSecond) * 1000 + Number(ns % nsPerSecond) / 1_000_000;
}

export function formatDirectoryIdentity(stat: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>): string {
  const { dev, ino, birthtimeNs } = stat;
  if (dev <= maxSafeId && ino <= maxSafeId) {
    return `${dev}:${ino}:${birthtimeMilliseconds(birthtimeNs)}`;
  }
  return `bigint:${dev}:${ino}:${birthtimeNs}`;
}

export function formatLegacyDirectoryIdentity(stat: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>): string {
  return `${Number(stat.dev)}:${Number(stat.ino)}:${birthtimeMilliseconds(stat.birthtimeNs)}`;
}

export function isUnprovableLegacyDirectoryIdentity(value: string): boolean {
  const parts = value.split(':');
  if (parts.length !== 3) return false;
  return parts.slice(0, 2).some(part => /^\d+$/.test(part) && BigInt(part) > maxSafeId);
}

function parseDirectoryIdentity(value: string): DirectoryIdentityParts | null {
  const exact = value.startsWith('bigint:');
  const parts = (exact ? value.slice('bigint:'.length) : value).split(':');
  if (parts.length !== 3) return null;
  const [rawDev, rawIno, rawBirth] = parts;
  if (!/^\d+$/.test(rawDev) || !/^\d+$/.test(rawIno)) return null;
  const dev = BigInt(rawDev);
  const ino = BigInt(rawIno);
  if (ino === 0n) return null;
  if (exact) {
    if (!/^\d+$/.test(rawBirth)) return null;
    const birthtimeNs = BigInt(rawBirth);
    return birthtimeNs > 0n ? { dev, ino, birthtimeNs, birthtimeMs: birthtimeMilliseconds(birthtimeNs) } : null;
  }
  // An old numeric ID outside the safe range cannot prove which directory was recorded.
  if (dev > maxSafeId || ino > maxSafeId) return null;
  const birthtimeMs = Number(rawBirth);
  return Number.isFinite(birthtimeMs) && birthtimeMs > 0 ? { dev, ino, birthtimeMs } : null;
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
  if (recorded === current) return !isUnprovableLegacyDirectoryIdentity(recorded);
  const prev = parseDirectoryIdentity(recorded);
  const next = parseDirectoryIdentity(current);
  if (!prev || !next) return false;
  if (prev.dev === next.dev) return false;
  if (prev.ino !== next.ino) return false;
  if (prev.birthtimeNs !== undefined && next.birthtimeNs !== undefined
    ? prev.birthtimeNs !== next.birthtimeNs : Math.abs(prev.birthtimeMs - next.birthtimeMs) >= 1) return false;
  try {
    const baseStat = await fs.stat(baseRepo, { bigint: true });
    return baseStat.dev === next.dev;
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

/** Worktree contains initialized submodule data or files that parent-only snapshots cannot preserve. */
export class WorktreeSubmoduleError extends Error {
  readonly code = 'WORKTREE_SUBMODULE_UNSUPPORTED';
  constructor(message = 'submodule recovery is not supported; preserving worktree') {
    super(message);
    this.name = 'WorktreeSubmoduleError';
  }
}

async function assertAbsent(file: string): Promise<void> {
  try { await fs.lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('worktree is locked or explicitly kept');
}

async function assertNoSubmoduleMetadata(gitDir: string): Promise<void> {
  try { await fs.lstat(path.join(gitDir, 'modules')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new WorktreeSubmoduleError();
}

/**
 * Uninitialized submodules leave either no directory (for example under sparse-checkout or after
 * partial removal) or an empty regular placeholder directory, so parent-only snapshots lose no
 * submodule objects, index, or files. Any symlink, non-directory, nested file, or `.git` entry
 * stops recycling immediately.
 */
async function assertUninitializedSubmodulePath(worktreePath: string, relativePosixPath: string): Promise<void> {
  const segments = relativePosixPath.split('/');
  if (!relativePosixPath || segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.includes('\\'))) {
    throw new WorktreeSubmoduleError();
  }
  let current = worktreePath;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new WorktreeSubmoduleError();
    }
  }
  let entries: string[];
  try {
    entries = await fs.readdir(current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (entries.length > 0) {
    throw new WorktreeSubmoduleError();
  }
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
  // A parent snapshot preserves gitlink OIDs, not an initialized submodule's objects, index, or files.
  // worktree remove --force deletes modules/ too, including child-only commits.
  await assertNoSubmoduleMetadata(gitDir.trim());
  const { stdout: entries } = await gitExec(['ls-files', '--stage', '-z'], meta.path, { maxBuffer: GIT_LISTING_MAX_BUFFER });
  const submodulePaths = new Set<string>();
  for (const entry of entries.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const tab = entry.indexOf('\t');
    if (tab === -1) throw new WorktreeSubmoduleError();
    submodulePaths.add(entry.slice(tab + 1));
  }
  for (const submodulePath of submodulePaths) {
    await assertUninitializedSubmodulePath(meta.path, submodulePath);
  }
}
