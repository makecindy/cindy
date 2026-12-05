/**
 * What the current account may read through the Host's Git and Worktree channels.
 *
 * The worktree registry lives at the profile root and is shared by every account that used this
 * Host; session rows are the only authoritative owner record. Reads therefore resolve their
 * targets against the current owner's local sessions (working directory, project root, bound
 * worktree) and refuse everything else before touching the filesystem.
 */
import { realpath } from 'node:fs/promises';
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
  /** Physical local directories this owner may read Git state from. */
  roots: string[];
}

export interface OwnerStampLike {
  dataOwnerId?: string | null;
  ownerGeneration?: number;
}

const ROOT_REALPATH_CONCURRENCY = 8;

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

/** Async containment: a stalled volume must never block the Host's event loop. */
export async function physicallyInside(roots: readonly string[], candidate: string): Promise<boolean> {
  const physical = await physicalDirectory(candidate);
  if (!physical) return false;
  return roots.some((root) => isWithinPhysicalRoot(physical, root));
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (cursor < items.length) {
      signal?.throwIfAborted();
      const index = cursor++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Snapshot of the current owner's readable local directories.
 *
 * SSH sessions store remote paths, so they never grant local filesystem scope. Duplicates are
 * collapsed before the (bounded, cancellable) realpath work so a hundred sessions sharing one
 * checkout cost one syscall each per distinct directory.
 */
export async function readOwnerWorktreeScope(
  client?: CurrentDbClientSnapshot | null,
  signal?: AbortSignal,
): Promise<OwnerWorktreeScope> {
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
      if (candidate) candidates.add(candidate);
    }
  }
  const deadline = performance.now() + 5_000;
  const resolved = await mapBounded([...candidates], ROOT_REALPATH_CONCURRENCY, signal,
    (candidate) => physicalDirectory(candidate, deadline - performance.now()));
  return { sessions: byId, roots: [...new Set(resolved.filter((root): root is string => root !== null))] };
}

/** Resolve a caller-supplied directory to its physical path, or null when it is out of scope. */
export async function resolveOwnedDirectory(
  candidate: string,
  scope: OwnerWorktreeScope,
): Promise<string | null> {
  const physical = await physicalDirectory(candidate);
  if (!physical) return null;
  return scope.roots.some((root) => isWithinPhysicalRoot(physical, root)) ? physical : null;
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
  return physicallyInside(scope.roots, dir);
}

/** The wire shape, so a record from another writer cannot leak extra keys through this channel. */
const WORKTREE_META_KEYS = [
  'sessionId', 'name', 'path', 'baseRepo', 'branch', 'sourceBranch', 'createdAt', 'generation',
  'recoveryKey', 'quarantinePath', 'backgroundCheckoutPending', 'ephemeral', 'multibox', 'multiboxEnv',
  'pendingSessionTransfer', 'ownerStamp',
] as const;

function wireWorktreeMeta(meta: WorktreeMeta): WorktreeMeta {
  const copy: Record<string, unknown> = {};
  for (const key of WORKTREE_META_KEYS) {
    const value = (meta as unknown as Record<string, unknown>)[key];
    if (value !== undefined) copy[key] = value;
  }
  return copy as unknown as WorktreeMeta;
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
): WorktreeMeta[] {
  const ownerId = currentOwner.dataOwnerId;
  if (!ownerId) return [];
  return entries.filter((meta) => {
    if (!meta || typeof meta !== 'object') return false;
    if (typeof meta.sessionId !== 'string' || typeof meta.path !== 'string') return false;
    const stamp = (meta as { ownerStamp?: OwnerStampLike }).ownerStamp;
    if (stamp !== undefined) return stamp?.dataOwnerId === ownerId;
    return scope.sessions.has(meta.sessionId);
  }).map(wireWorktreeMeta);
}
