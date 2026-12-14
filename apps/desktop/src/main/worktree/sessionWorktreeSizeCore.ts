import fs from 'node:fs/promises';
import path from 'node:path';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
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
  const file = path.join(gitDir, name);
  const metadata = await fs.lstat(file, { bigint: true });
  if (!metadata.isFile() || metadata.size > 32768n) return null;
  const target = (await fs.readFile(file, { encoding: 'utf8', signal })).trim();
  return target ? fs.realpath(path.resolve(gitDir, target)) : null;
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
    const [commonDir, backlink] = await Promise.all([
      readGitMetadataPath(gitDir, 'commondir', signal),
      readGitMetadataPath(gitDir, 'gitdir', signal),
    ]);
    if (!commonDir || path.relative(baseGitDir, commonDir) !== ''
      || !backlink || path.relative(path.join(directory, '.git'), backlink) !== '') return null;
    const identity = `${original.dev}:${original.ino}:${original.birthtimeNs}`;
    const size = await estimateDirectoryDiskBytes(directory, 'background', undefined, signal, false, identity, admit);
    if (!size || signal.aborted || !(await admit()) || signal.aborted) return null;
    return { bytes: size.bytes, measuredAt: size.measuredAt };
  } catch {
    return null;
  }
}
