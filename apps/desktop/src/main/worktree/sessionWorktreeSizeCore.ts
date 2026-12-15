import fs from 'node:fs/promises';
import path from 'node:path';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { resolveWorktreeGitDirFast } from './conflictSnapshot.js';
import { estimateDirectoryDiskBytes } from './idleWorktreeCleanup.js';
import type { WorktreeMeta } from './types.js';

type LocalSessionCheckout = { worktreePath: string | null; projectDir: string | null };

export async function readLocalSessionCheckout(owner: CurrentDbClientSnapshot | null, sessionId: string) {
  if (!owner || owner !== getCurrentDbClientSnapshot()) return null;
  const ref = await owner.client.queryOne<LocalSessionCheckout>(
    "SELECT worktree_path AS worktreePath, project_dir AS projectDir FROM sessions WHERE id = ? AND remote_host_id IS NULL AND status NOT IN ('archived', 'deleted')",
    [sessionId],
  ).catch(() => undefined);
  return owner === getCurrentDbClientSnapshot() ? ref ?? null : null;
}

export function matchesLocalSessionCheckout(ref: LocalSessionCheckout | null | undefined, meta: WorktreeMeta): boolean {
  return Boolean(ref?.worktreePath && path.isAbsolute(ref.worktreePath)
    && path.relative(ref.worktreePath, meta.path) === '' && path.isAbsolute(meta.baseRepo)
    && (!ref.projectDir || (path.isAbsolute(ref.projectDir) && path.relative(ref.projectDir, meta.baseRepo) === '')));
}

export async function sessionStillOwnsCheckout(owner: CurrentDbClientSnapshot | null, meta: WorktreeMeta): Promise<boolean> {
  return matchesLocalSessionCheckout(await readLocalSessionCheckout(owner, meta.sessionId), meta);
}

async function readGitMetadataPath(gitDir: string, name: 'gitdir' | 'commondir', signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  const bytes = await readBoundedFileNoFollow(path.join(gitDir, name), 32 * 1024, { nonBlocking: true });
  signal.throwIfAborted();
  const target = bytes?.toString('utf8').trim();
  return target ? fs.realpath(path.resolve(gitDir, target)) : null;
}

async function matchesRegisteredGitCheckout(directory: string, baseRepo: string, signal: AbortSignal): Promise<boolean> {
  const base = await fs.realpath(baseRepo);
  const [gitDir, baseGitDir] = await Promise.all([resolveWorktreeGitDirFast(directory), resolveWorktreeGitDirFast(base)]);
  if (!gitDir || !baseGitDir || path.relative(path.join(baseGitDir, 'worktrees'), path.dirname(gitDir)) !== '') return false;
  if (path.relative(gitDir, await fs.realpath(gitDir)) !== '') return false;
  const [commonDir, backlink] = await Promise.all([
    readGitMetadataPath(gitDir, 'commondir', signal),
    readGitMetadataPath(gitDir, 'gitdir', signal),
  ]);
  return Boolean(commonDir && path.relative(baseGitDir, commonDir) === ''
    && backlink && path.relative(path.join(directory, '.git'), backlink) === '');
}

export async function measureSessionWorktree(
  meta: WorktreeMeta,
  registeredPath: string,
  signal: AbortSignal,
  admit: () => Promise<boolean>,
  readRegistration: () => WorktreeMeta | null | undefined,
): Promise<{ bytes: number; measuredAt: number } | null> {
  try {
    if (!path.isAbsolute(registeredPath) || path.relative(meta.path, registeredPath) !== '') return null;
    signal.throwIfAborted();
    const original = await fs.lstat(registeredPath, { bigint: true });
    if (!original.isDirectory() || original.isSymbolicLink()) return null;
    const directory = await fs.realpath(registeredPath);
    if (!(await matchesRegisteredGitCheckout(directory, meta.baseRepo, signal))) return null;
    const stillAdmitted = async () => {
      if (signal.aborted || !(await admit()) || signal.aborted) return false;
      const current = readRegistration();
      return Boolean(current && !current.quarantinePath
        && path.relative(meta.path, current.path) === ''
        && path.relative(meta.baseRepo, current.baseRepo) === '');
    };
    const identity = `${original.dev}:${original.ino}:${original.birthtimeNs}`;
    const size = await estimateDirectoryDiskBytes(directory, 'background', undefined, signal, false, identity, async () =>
      await stillAdmitted() && await matchesRegisteredGitCheckout(directory, meta.baseRepo, signal));
    if (!size || !(await stillAdmitted()) || signal.aborted) return null;
    return { bytes: size.bytes, measuredAt: size.measuredAt };
  } catch {
    return null;
  }
}
