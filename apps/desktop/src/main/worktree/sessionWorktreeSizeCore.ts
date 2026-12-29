import fs from 'node:fs/promises';
import path from 'node:path';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { resolveWorktreeGitDirFast } from './conflictSnapshot.js';
import { isRepositorySubdirectory } from './detectCwd.js';
import { estimateYieldingDiskBytes } from './idleWorktreeCleanup.js';
import { WINDOWS_PASSIVE_SIZE_BUDGET_MS } from './worktreeProbeDemand.js';
import type { WorktreeSizeEstimate } from './worktreeSizeQueue.js';
import type { WorktreeMeta } from './types.js';

type LocalSessionCheckout = { worktreePath: string | null; workingDir: string | null; projectDir: string | null };

async function readLocalSessionCheckout(owner: CurrentDbClientSnapshot | null, sessionId: string) {
  if (!owner || owner !== getCurrentDbClientSnapshot()) return null;
  const ref = await owner.client.queryOne<LocalSessionCheckout>(
    "SELECT worktree_path AS worktreePath, working_dir AS workingDir, project_dir AS projectDir FROM sessions WHERE id = ? AND remote_host_id IS NULL AND status NOT IN ('archived', 'deleted')",
    [sessionId],
  ).catch(() => undefined);
  return owner === getCurrentDbClientSnapshot() ? ref ?? null : null;
}

function matchesAbsolutePath(directory: string | null | undefined, expected: string): boolean {
  return Boolean(directory && path.isAbsolute(directory) && path.isAbsolute(expected)
    && path.relative(directory, expected) === '');
}

async function matchesLocalSessionCheckout(ref: LocalSessionCheckout | null, meta: WorktreeMeta): Promise<boolean> {
  if (!ref || !matchesAbsolutePath(ref.worktreePath, meta.path) || !path.isAbsolute(meta.baseRepo)) return false;
  return !ref.projectDir || matchesAbsolutePath(ref.projectDir, meta.baseRepo)
    || isRepositorySubdirectory(ref.projectDir, meta.baseRepo);
}

async function matchesBorrowedCheckout(ref: LocalSessionCheckout | null, meta: WorktreeMeta): Promise<boolean> {
  return matchesAbsolutePath(ref?.worktreePath || ref?.workingDir, meta.path)
    && (!ref?.projectDir || matchesAbsolutePath(ref.projectDir, meta.baseRepo)
      || matchesAbsolutePath(ref.projectDir, meta.path)
      || await isRepositorySubdirectory(ref.projectDir, meta.baseRepo));
}

async function sessionStillOwnsCheckout(owner: CurrentDbClientSnapshot, meta: WorktreeMeta): Promise<boolean> {
  return matchesLocalSessionCheckout(await readLocalSessionCheckout(owner, meta.sessionId), meta);
}

export function legacySessionWorktreeSize(size: WorktreeSizeEstimate | null) {
  return size && { bytes: size.bytes, measuredAt: size.measuredAt };
}

export async function readSessionWorktreeSize(
  owner: CurrentDbClientSnapshot | null,
  sessionId: string,
  signal: AbortSignal,
  readRegistry: () => readonly WorktreeMeta[],
  isCurrent: () => boolean,
): Promise<WorktreeSizeEstimate | null> {
  if (!owner || signal.aborted || !isCurrent()) return null;
  const ref = await readLocalSessionCheckout(owner, sessionId);
  if (!ref || signal.aborted || !isCurrent()) return null;
  const entries = readRegistry();
  const canRead = (entry: WorktreeMeta) => !entry.quarantinePath
    && (entry.ownerStamp === undefined || entry.ownerStamp?.dataOwnerId === owner.userId);
  const own = entries.find(entry => entry.sessionId === sessionId);
  let meta = own;
  if (!meta) {
    for (const entry of entries) {
      if (canRead(entry) && await matchesBorrowedCheckout(ref, entry)) {
        meta = entry;
        break;
      }
    }
  }
  if (!meta || !canRead(meta)) return null;
  if (own && !(await matchesLocalSessionCheckout(ref, own))) return null;
  if (signal.aborted || !isCurrent() || owner !== getCurrentDbClientSnapshot()) return null;

  const readRegistration = () => {
    const current = readRegistry().find(entry => entry.sessionId === meta.sessionId);
    return current && canRead(current) && current.ownerStamp?.dataOwnerId === meta.ownerStamp?.dataOwnerId
      ? current : null;
  };
  const admit = async () => {
    if (!isCurrent() || !(await sessionStillOwnsCheckout(owner, meta))) return false;
    if (!own && !(await matchesBorrowedCheckout(await readLocalSessionCheckout(owner, sessionId), meta))) return false;
    return isCurrent() && owner === getCurrentDbClientSnapshot();
  };
  if (!own && !(await admit())) return null;
  return measureSessionWorktree(meta, signal, admit, readRegistration);
}

async function readGitMetadataPath(gitDir: string, name: 'gitdir' | 'commondir', signal: AbortSignal): Promise<string | null> {
  signal.throwIfAborted();
  const bytes = await readBoundedFileNoFollow(path.join(gitDir, name), 32 * 1024, { nonBlocking: true });
  signal.throwIfAborted();
  const target = bytes?.toString('utf8').trim();
  return target ? fs.realpath(path.resolve(gitDir, target)) : null;
}

export async function matchesRegisteredGitCheckout(directory: string, baseRepo: string, signal: AbortSignal): Promise<boolean> {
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

async function measureSessionWorktree(
  meta: WorktreeMeta,
  signal: AbortSignal,
  admit: () => Promise<boolean>,
  readRegistration: () => WorktreeMeta | null | undefined,
): Promise<WorktreeSizeEstimate | null> {
  try {
    signal.throwIfAborted();
    const original = await fs.lstat(meta.path, { bigint: true });
    if (!original.isDirectory() || original.isSymbolicLink()) return null;
    const directory = await fs.realpath(meta.path);
    if (!(await matchesRegisteredGitCheckout(directory, meta.baseRepo, signal))) return null;
    const stillAdmitted = async () => {
      if (signal.aborted || !(await admit()) || signal.aborted) return false;
      const current = readRegistration();
      return Boolean(current && !current.quarantinePath
        && matchesAbsolutePath(current.path, meta.path)
        && matchesAbsolutePath(current.baseRepo, meta.baseRepo));
    };
    const identity = `${original.dev}:${original.ino}:${original.birthtimeNs}`;
    const budget = process.platform === 'win32'
      ? AbortSignal.any([signal, AbortSignal.timeout(WINDOWS_PASSIVE_SIZE_BUDGET_MS)]) : signal;
    const size = await estimateYieldingDiskBytes(directory, budget, {
      expectedIdentity: identity,
      admit: async () => await stillAdmitted() && await matchesRegisteredGitCheckout(directory, meta.baseRepo, signal),
    });
    if (!size || !(await stillAdmitted()) || signal.aborted) return null;
    return { bytes: size.bytes, measuredAt: size.measuredAt, approximate: size.approximate };
  } catch {
    return null;
  }
}
