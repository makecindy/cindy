import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  getDbClient,
  type CurrentDbClientSnapshot,
} from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { physicalWorktreeKey } from '../../../desktop/src/main/worktree/resourceLock.js';
import { parseManagedWorktreePath } from '../../../desktop/src/main/worktree/restorePlanCore.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';

export interface SessionDirectoryRow {
  id: string;
  status: string | null;
  workingDir: string | null;
  projectDir: string | null;
  worktreePath: string | null;
  remoteHostId: string | null;
}

export interface OwnerWorktreeScope {
  sessions: Map<string, SessionDirectoryRow>;
  roots: string[];
  signal?: AbortSignal;
}

export interface OwnerStampLike {
  dataOwnerId?: string | null;
  ownerGeneration?: number;
}

async function physicalDirectory(candidate: string, timeoutMs = 5_000): Promise<string | null> {
  if (timeoutMs <= 0) return null;
  try {
    return await runBoundedWorkdirOperation(candidate, 'owner-worktree-realpath:' + candidate, timeoutMs, () => realpath(candidate));
  } catch {
    return null;
  }
}

export function isWithinPhysicalRoot(physicalPath: string, root: string): boolean {
  const relative = path.relative(root, physicalPath);
  if (relative === '') return true;
  if (path.isAbsolute(relative)) return false;
  return relative !== '..' && !relative.startsWith('..' + path.sep);
}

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

export async function resolveBoundWorktreeBase(
  meta: WorktreeMeta,
  row: SessionDirectoryRow,
  owner: OwnerStampLike,
): Promise<string | null> {
  if (!owner.dataOwnerId || !meta || typeof meta !== 'object'
    || meta.ownerStamp?.dataOwnerId !== owner.dataOwnerId
    || meta.sessionId !== row.id || row.remoteHostId || row.status === 'deleted'
    || meta.quarantinePath || meta.pendingSessionTransfer
    || !row.worktreePath || !row.projectDir
    || ![row.worktreePath, row.projectDir, meta.path, meta.baseRepo].every(value =>
      typeof value === 'string' && path.isAbsolute(value) && !value.split(/[\\/]/).includes('..'))) return null;
  try {
    const parsed = parseManagedWorktreePath(meta.path);
    if (!parsed) return null;
    const [base, declaredBase, project, rowCheckout, checkout] = await Promise.all([
      physicalWorktreeKey(parsed.baseRepo),
      physicalWorktreeKey(meta.baseRepo),
      physicalWorktreeKey(row.projectDir),
      physicalWorktreeKey(row.worktreePath),
      physicalWorktreeKey(meta.path),
    ]);
    if (path.relative(base, declaredBase) !== '' || path.relative(checkout, rowCheckout) !== '') return null;
    const expected = path.join(base, path.basename(path.dirname(path.resolve(meta.path))), parsed.name);
    if (path.relative(checkout, expected) !== ''
      || path.relative(base, project) === '' || !isWithinPhysicalRoot(project, base)) return null;
    return await realpath(parsed.baseRepo);
  } catch {
    return null;
  }
}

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

export type HostCreatedWorktreeMeta = Omit<WorktreeMeta, 'activatingBranch' | 'longPathRecovery' | 'checkoutTimeoutRecovery' | 'baseStale' | 'projectSubdir'>;
export type HostWorktreeMeta = Omit<HostCreatedWorktreeMeta, 'multiboxWarnings'>;

const WORKTREE_META_KEYS = [
  'sessionId', 'name', 'path', 'baseRepo', 'branch', 'sourceBranch', 'createdAt', 'generation',
  'recoveryKey', 'quarantinePath', 'backgroundCheckoutPending', 'ephemeral', 'pendingCommit', 'creationMs', 'sparseProfile', 'multibox', 'multiboxEnv',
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
