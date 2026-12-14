import fs from 'node:fs/promises';
import path from 'node:path';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { resolveWorktreeGitDirFast } from './conflictSnapshot.js';
import { estimateDirectoryDiskBytes } from './idleWorktreeCleanup.js';
import type { WorktreeMeta } from './types.js';

export async function readLocalSessionCheckout(owner: CurrentDbClientSnapshot | null, sessionId: string) {
  if (!owner || owner !== getCurrentDbClientSnapshot()) return null;
  const ref = await owner.client.queryOne<{ worktreePath: string | null; projectDir: string | null }>(
    "SELECT worktree_path AS worktreePath, project_dir AS projectDir FROM sessions WHERE id = ? AND remote_host_id IS NULL AND status NOT IN ('archived', 'deleted')",
    [sessionId],
  ).catch(() => undefined);
  return owner === getCurrentDbClientSnapshot() ? ref ?? null : null;
}

export async function sessionStillOwnsCheckout(owner: CurrentDbClientSnapshot | null, meta: WorktreeMeta): Promise<boolean> {
  const ref = await readLocalSessionCheckout(owner, meta.sessionId);
  return Boolean(ref?.worktreePath && ref.projectDir
    && path.relative(ref.worktreePath, meta.path) === '' && path.relative(ref.projectDir, meta.baseRepo) === '');
}

export async function measureSessionWorktree(
  meta: WorktreeMeta,
  registeredPath: string,
  signal: AbortSignal,
  admit: () => Promise<boolean>,
): Promise<{ bytes: number; measuredAt: number } | null> {
  try {
    if (!path.isAbsolute(registeredPath) || path.relative(meta.path, registeredPath) !== '') return null;
    signal.throwIfAborted();
    const original = await fs.lstat(registeredPath, { bigint: true });
    if (!original.isDirectory() || original.isSymbolicLink()) return null;
    const [directory, base] = await Promise.all([fs.realpath(registeredPath), fs.realpath(meta.baseRepo)]);
    const [gitDir, baseGitDir] = await Promise.all([resolveWorktreeGitDirFast(directory), resolveWorktreeGitDirFast(base)]);
    if (!gitDir || !baseGitDir || path.relative(path.join(baseGitDir, 'worktrees'), path.dirname(gitDir)) !== '') return null;
    if (path.relative(gitDir, await fs.realpath(gitDir)) !== '') return null;
    const backlink = path.join(gitDir, 'gitdir');
    const metadata = await fs.lstat(backlink, { bigint: true });
    if (!metadata.isFile() || metadata.size > 32768n) return null;
    const target = await fs.readFile(backlink, { encoding: 'utf8', signal });
    if (path.relative(path.join(directory, '.git'), await fs.realpath(path.resolve(gitDir, target.trim()))) !== '') return null;
    const identity = `${original.dev}:${original.ino}:${original.birthtimeNs}`;
    const size = await estimateDirectoryDiskBytes(directory, 'background', undefined, signal, false, identity, admit);
    if (!size || signal.aborted || !(await admit()) || signal.aborted) return null;
    return { bytes: size.bytes, measuredAt: size.measuredAt };
  } catch {
    return null;
  }
}
