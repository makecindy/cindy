/**
 * What the current account may read through the Host's Git and Worktree channels.
 *
 * The worktree registry lives at the profile root and is shared by every account that used this
 * Host; session rows are the only authoritative owner record. Reads therefore resolve their
 * targets against the current owner's local sessions (working directory, project root, bound
 * worktree) and refuse everything else before touching the filesystem.
 */
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  getDbClient,
  type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';

export interface SessionDirectoryRow {
  id: string;
  status: string | null;
  workingDir: string | null;
  projectDir: string | null;
  worktreePath: string | null;
  /** Non-null means the agent runs on another machine; its directories are remote paths. */
  remoteHostId: string | null;
}

export interface OwnerWorktreeScope {
  /** Local sessions that exist in the current owner's database, keyed by id. */
  sessions: Map<string, SessionDirectoryRow>;
  /** Local directories recorded for this owner; resolve only when checking a target. */
  roots: string[];
  signal?: AbortSignal;
}

export interface OwnerStampLike {
  dataOwnerId?: string | null;
  ownerGeneration?: number;
}

/** Resolve a caller-supplied path off the request thread; null when it is gone or unreadable. */
async function physicalDirectory(candidate: string, timeoutMs = 5_000): Promise<string | null> {
  if (timeoutMs <= 0) return null;
  try {
    return await runBoundedWorkdirOperation(candidate, 'owner-worktree-realpath:' + candidate, timeoutMs, () => realpath(candidate));
  } catch {
    return null;
  }
}

/** Containment by path segments: correct for volume roots and case-normalized realpaths. */
export function isWithinPhysicalRoot(physicalPath: string, root: string): boolean {
  const relative = path.relative(root, physicalPath);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  // Only the parent itself and paths below it leave the root; a sibling named "..notes" is a
  // legitimate child of the root, not a traversal.
  return relative !== '..' && !relative.startsWith('..' + path.sep);
}

/**
 * Snapshot of the current owner's readable local directories.
 *
 * SSH sessions store remote paths, so they never grant local filesystem scope.
 */
export async function readOwnerWorktreeScope(
  client?: CurrentDbClientSnapshot | null,
  signal?: AbortSignal,
): Promise<OwnerWorktreeScope> {
  signal?.throwIfAborted();
  const db = client?.client ?? getDbClient();
  const rows = await db.drizzle
    .select({
      id: sessions.id,
      status: sessions.status,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      worktreePath: sessions.worktreePath,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions);
  const byId = new Map<string, SessionDirectoryRow>();
  const candidates = new Set<string>();
  for (const row of rows) {
    if (row.remoteHostId) continue;
    byId.set(row.id, row);
    for (const candidate of [row.workingDir, row.projectDir, row.worktreePath]) {
      if (candidate && path.isAbsolute(candidate)) candidates.add(path.resolve(candidate));
    }
  }
  return { sessions: byId, roots: [...candidates], signal };
}

/** Resolve a caller-supplied directory to its physical path, or null when it is out of scope. */
export async function resolveOwnedDirectory(
  candidate: string,
  scope: OwnerWorktreeScope,
): Promise<string | null> {
  scope.signal?.throwIfAborted();
  if (scope.roots.length === 0) return null;
  const requested = path.resolve(candidate);
  const physical = await physicalDirectory(requested);
  if (!physical) return null;
  scope.signal?.throwIfAborted();
  if (scope.roots.includes(requested) || scope.roots.includes(physical)) return physical;

  const likelyRoots: string[] = [];
  const aliases: string[] = [];
  for (const root of scope.roots) {
    const spelling = root.toLowerCase();
    const likely = isWithinPhysicalRoot(requested.toLowerCase(), spelling)
      || isWithinPhysicalRoot(physical.toLowerCase(), spelling);
    (likely ? likelyRoots : aliases).push(root);
  }
  const deadline = performance.now() + 5_000;
  for (const root of [...likelyRoots, ...aliases]) {
    scope.signal?.throwIfAborted();
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const resolved = await physicalDirectory(root, remaining);
    if (resolved && isWithinPhysicalRoot(physical, resolved)) return physical;
  }
  return null;
}

export async function resolveMissingOwnedLeaf(candidate: string, scope: OwnerWorktreeScope): Promise<string | null> {
  if (!path.isAbsolute(candidate)) return null;
  const requested = path.resolve(candidate);
  const parent = await resolveOwnedDirectory(path.dirname(requested), scope);
  if (!parent) return null;
  scope.signal?.throwIfAborted();
  const leaf = path.join(parent, path.basename(requested));
  try {
    await runBoundedWorkdirOperation(leaf, 'owner-worktree-lstat:' + leaf, 5_000, () => lstat(leaf));
    return null;
  } catch (error) {
    scope.signal?.throwIfAborted();
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? leaf : null;
  }
}

/**
 * Directories an active task of this owner is using right now. Archived and deleted tasks do not
 * protect a worktree; unknown status does (fail-closed, matching the desktop cleanup port).
 */
export function activeWorktreePaths(scope: OwnerWorktreeScope): string[] {
  const paths: string[] = [];
  for (const row of scope.sessions.values()) {
    if (row.status === 'archived' || row.status === 'deleted') continue;
    if (row.worktreePath) paths.push(row.worktreePath);
    if (row.workingDir) paths.push(row.workingDir);
  }
  return [...new Set(paths)];
}

export async function scopeAuthorizesDirectory(scope: OwnerWorktreeScope, dir: string): Promise<boolean> {
  return (await resolveOwnedDirectory(dir, scope)) !== null;
}

/** Wire shape of the locked v1 Host worktree read channels (`worktree:get-for-session` / `worktree:list-all`). */
export type HostWorktreeMeta = Omit<WorktreeMeta, 'multiboxWarnings'>;

/** The wire shape, so a record from another writer cannot leak extra keys through this channel. */
const WORKTREE_META_KEYS = [
  'sessionId', 'name', 'path', 'baseRepo', 'branch', 'sourceBranch', 'createdAt', 'generation',
  'recoveryKey', 'quarantinePath', 'backgroundCheckoutPending', 'ephemeral', 'multibox', 'multiboxEnv',
  'pendingSessionTransfer', 'ownerStamp',
] as const satisfies readonly (keyof HostWorktreeMeta)[];

function wireWorktreeMeta(meta: WorktreeMeta): HostWorktreeMeta {
  const copy: Record<string, unknown> = {};
  for (const key of WORKTREE_META_KEYS) {
    const value = (meta as unknown as Record<string, unknown>)[key];
    if (value !== undefined) copy[key] = value;
  }
  return copy as unknown as HostWorktreeMeta;
}

/**
 * Project the shared registry onto the current owner.
 *
 * Only trusted associations attribute an entry: a session of this owner, or the owner stamp every
 * current writer records at creation. A legacy entry with neither is hidden — the base repository
 * alone never proves who created it.
 */
export function projectWorktreeRegistry(
  entries: readonly WorktreeMeta[],
  scope: OwnerWorktreeScope,
  currentOwner: OwnerStampLike,
): HostWorktreeMeta[] {
  return entries.filter(meta => ownsWorktreeMeta(meta, scope, currentOwner)).map(wireWorktreeMeta);
}

export function ownsWorktreeMeta(meta: WorktreeMeta, scope: OwnerWorktreeScope, owner: OwnerStampLike): boolean {
  const ownerId = owner.dataOwnerId;
  if (!ownerId || !meta || typeof meta !== 'object') return false;
  if (typeof meta.sessionId !== 'string' || typeof meta.path !== 'string') return false;
  const stamp = meta.ownerStamp;
  return stamp !== undefined ? stamp?.dataOwnerId === ownerId : scope.sessions.has(meta.sessionId);
}
