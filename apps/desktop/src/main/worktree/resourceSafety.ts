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
  if (dev > maxSafeId || ino > maxSafeId) return null;
  const birthtimeMs = Number(rawBirth);
  return Number.isFinite(birthtimeMs) && birthtimeMs > 0 ? { dev, ino, birthtimeMs } : null;
}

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

export const WORKTREE_GIT_LOCK_FILES = ['locked', 'index.lock', 'HEAD.lock'] as const;
export type WorktreeGitLockName = (typeof WORKTREE_GIT_LOCK_FILES)[number];

export class WorktreeGitLockError extends Error {
  readonly code = 'WORKTREE_GIT_LOCKED';
  readonly lockName: WorktreeGitLockName;
  constructor(lockName: WorktreeGitLockName) {
    super(`worktree is locked (${lockName})`);
    this.name = 'WorktreeGitLockError';
    this.lockName = lockName;
  }
}

export type WorktreeSubmoduleErrorCode =
  | 'WORKTREE_SUBMODULE_UNSUPPORTED'
  | 'WORKTREE_SUBMODULE_DIRTY'
  | 'WORKTREE_SUBMODULE_UNPUSHED';

export class WorktreeSubmoduleError extends Error {
  readonly code: WorktreeSubmoduleErrorCode;
  constructor(
    message = 'submodule recovery is not supported; preserving worktree',
    code: WorktreeSubmoduleErrorCode = 'WORKTREE_SUBMODULE_UNSUPPORTED',
  ) {
    super(message);
    this.name = 'WorktreeSubmoduleError';
    this.code = code;
  }
}

async function assertAbsent(file: string): Promise<void> {
  try { await fs.lstat(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error('worktree is locked or explicitly kept');
}

async function findWorktreeGitLockInDir(gitDir: string): Promise<WorktreeGitLockName | null> {
  for (const name of WORKTREE_GIT_LOCK_FILES) {
    try {
      await fs.lstat(path.join(gitDir, name), { bigint: true });
      return name;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
  return null;
}

const MAX_GITFILE_BYTES = 16_384n;

function sameResolvedPath(left: string, right: string): boolean {
  const resolvedLeft = path.resolve(left);
  const resolvedRight = path.resolve(right);
  return process.platform === 'win32'
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function isOutsideTrustedUncRoots(value: string, roots: readonly string[]): boolean {
  if (path.sep !== '\\' || !value.startsWith('\\\\')) return false;
  return !roots.some(root => {
    const relative = path.relative(root, value);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  });
}

export async function detectWorktreeGitLock(
  meta: Pick<WorktreeMeta, 'path' | 'baseRepo'>,
): Promise<WorktreeGitLockName | null> {
  const link = path.join(meta.path, '.git');
  let linkStat;
  try {
    linkStat = await fs.lstat(link, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!linkStat.isFile() || linkStat.isSymbolicLink() || linkStat.size > MAX_GITFILE_BYTES) return null;
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(link, 'utf8'));
  if (!match) return null;
  const realBaseRepo = await physicalWorktreeKey(meta.baseRepo);
  const trustedRoots = [path.resolve(meta.baseRepo), realBaseRepo];
  const expectedCommonDirs = [path.join(realBaseRepo, '.git'), realBaseRepo];
  const expectedCommonDirPaths = [
    path.join(path.resolve(meta.baseRepo), '.git'),
    path.resolve(meta.baseRepo),
    ...expectedCommonDirs,
  ];
  const additionalCommonDirs: string[] = [];
  try {
    const baseDotGit = path.join(meta.baseRepo, '.git');
    const baseDotGitStat = await fs.lstat(baseDotGit, { bigint: true });
    if (baseDotGitStat.isFile() && !baseDotGitStat.isSymbolicLink() && baseDotGitStat.size <= MAX_GITFILE_BYTES) {
      const baseMatch = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(baseDotGit, 'utf8'));
      if (baseMatch) {
        const candidateBaseDotGitPath = path.resolve(meta.baseRepo, baseMatch[1]);
        if (!isOutsideTrustedUncRoots(candidateBaseDotGitPath, trustedRoots)) {
          additionalCommonDirs.push(candidateBaseDotGitPath);
          if (path.basename(path.dirname(candidateBaseDotGitPath)).toLowerCase() === 'worktrees') {
            const parent = path.dirname(path.dirname(candidateBaseDotGitPath));
            if (!isOutsideTrustedUncRoots(parent, trustedRoots)) {
              additionalCommonDirs.push(parent);
            }
          }
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const resolvedGitDir = path.resolve(meta.path, match[1]);
  if (isOutsideTrustedUncRoots(resolvedGitDir, trustedRoots)) return null;
  for (const commonDir of additionalCommonDirs) {
    const real = await physicalWorktreeKey(commonDir);
    expectedCommonDirs.push(real);
    expectedCommonDirPaths.push(commonDir, real);
  }
  if (!expectedCommonDirPaths.some(commonDir =>
    sameResolvedPath(path.dirname(resolvedGitDir), path.join(commonDir, 'worktrees')))) return null;
  let gitDirStat;
  try {
    gitDirStat = await fs.lstat(resolvedGitDir, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!gitDirStat.isDirectory() || gitDirStat.isSymbolicLink()) return null;
  const realGitDir = await physicalWorktreeKey(resolvedGitDir);
  let commonDirRaw: string;
  try {
    const commonDirFile = path.join(resolvedGitDir, 'commondir');
    const commonDirStat = await fs.lstat(commonDirFile, { bigint: true });
    if (!commonDirStat.isFile() || commonDirStat.isSymbolicLink() || commonDirStat.size > MAX_GITFILE_BYTES) return null;
    commonDirRaw = (await fs.readFile(commonDirFile, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!commonDirRaw) return null;
  const resolvedCommonDir = path.resolve(resolvedGitDir, commonDirRaw);
  if (isOutsideTrustedUncRoots(resolvedCommonDir, trustedRoots)
    || !expectedCommonDirPaths.some(commonDir => sameResolvedPath(resolvedCommonDir, commonDir))) return null;
  const realCommonDir = await physicalWorktreeKey(resolvedCommonDir);
  if (path.dirname(realGitDir) !== path.join(realCommonDir, 'worktrees')) return null;
  let backLinkRaw: string;
  try {
    const backLinkFile = path.join(resolvedGitDir, 'gitdir');
    const backLinkStat = await fs.lstat(backLinkFile, { bigint: true });
    if (!backLinkStat.isFile() || backLinkStat.isSymbolicLink() || backLinkStat.size > MAX_GITFILE_BYTES) return null;
    backLinkRaw = (await fs.readFile(backLinkFile, 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (!backLinkRaw) return null;
  const resolvedBackLink = path.resolve(resolvedGitDir, backLinkRaw);
  const realWorktree = await physicalWorktreeKey(meta.path);
  if (isOutsideTrustedUncRoots(resolvedBackLink, [path.resolve(meta.path), realWorktree])) return null;
  const expectedBackLink = path.join(realWorktree, '.git');
  if (![path.join(path.resolve(meta.path), '.git'), expectedBackLink].some(backLink =>
    sameResolvedPath(resolvedBackLink, backLink))) return null;
  const realBackLink = await physicalWorktreeKey(resolvedBackLink);
  if (realBackLink !== expectedBackLink) return null;
  if (!expectedCommonDirs.includes(realCommonDir)) return null;
  return findWorktreeGitLockInDir(resolvedGitDir);
}

async function assertNoSubmoduleMetadata(gitDir: string): Promise<void> {
  try { await fs.lstat(path.join(gitDir, 'modules')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new WorktreeSubmoduleError();
}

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

export async function gitMetadataUsable(worktreePath: string): Promise<boolean> {
  return await gitMetadataStatus(worktreePath) === 'present';
}

export async function gitMetadataStatus(
  worktreePath: string,
  probe?: { baseRepo: string; linkOnly?: boolean },
): Promise<'present' | 'missing' | 'untrusted'> {
  const link = path.join(worktreePath, '.git');
  let stat;
  try { stat = await fs.lstat(link); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
  if (probe && path.sep === '\\' && (stat.isSymbolicLink() || (stat.isFile() && stat.size > MAX_GITFILE_BYTES))) {
    return 'untrusted';
  }
  if (!stat.isFile() || (probe?.linkOnly && path.sep !== '\\')) return 'present';
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(link, 'utf8'));
  if (!match) return 'present';
  const gitDir = path.resolve(worktreePath, match[1]);
  if (probe && isOutsideTrustedUncRoots(gitDir, [path.resolve(probe.baseRepo)])
    && isOutsideTrustedUncRoots(gitDir, [await physicalWorktreeKey(probe.baseRepo)])) return 'untrusted';
  if (probe?.linkOnly) return 'present';
  try {
    await fs.stat(gitDir);
    return 'present';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw error;
  }
}

export async function assertWorktreeGitIdentity(meta: WorktreeMeta, options?: { allowSubmodules?: boolean }): Promise<void> {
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
  const lockName = await findWorktreeGitLockInDir(gitDir.trim());
  if (lockName) throw new WorktreeGitLockError(lockName);
  if (options?.allowSubmodules) return;
  await assertNoSubmoduleMetadata(gitDir.trim());
  const { stdout: entries } = await gitExec(['ls-files', '--stage', '-z'], meta.path, {
    maxBuffer: GIT_LISTING_MAX_BUFFER,
    disableFsMonitor: true,
  });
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
