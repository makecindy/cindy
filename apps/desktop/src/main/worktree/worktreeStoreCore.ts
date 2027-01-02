import os from 'node:os';
import path from 'node:path';

import type { WorktreeMeta } from './types';
import { createLogger } from '../logger';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import {
  isWindowsPathLike,
  normalizeWorkingDirForStorage,
  workingDirComparisonKey,
  workingDirEquals,
} from '../../shared/workingDir.js';

const log = createLogger('worktreeStore');

interface WorktreesStoreShape {
  worktrees: Record<string, WorktreeMeta>;
}

interface SafeDirectoryCleanupStoreShape {
  pending: string[];
}

export interface WorktreesStoreBackend {
  get(key: 'worktrees', defaultValue: WorktreesStoreShape['worktrees']): WorktreesStoreShape['worktrees'];
  set(key: 'worktrees', value: WorktreesStoreShape['worktrees'], beforeWrite?: () => void): void;
}

export interface SafeDirectoryCleanupStoreBackend {
  get(key: 'pending', defaultValue: SafeDirectoryCleanupStoreShape['pending']): SafeDirectoryCleanupStoreShape['pending'];
  set(key: 'pending', value: SafeDirectoryCleanupStoreShape['pending']): void;
}

export interface WorktreeStorePorts {
  getStore(): WorktreesStoreBackend;
  getSnapshotStore(): Pick<WorktreesStoreBackend, 'get'>;
  getCleanupStore(): SafeDirectoryCleanupStoreBackend;
  getOwnerStamp(): DataOwnerPushStamp;
}

function isCurrentOwner(owner: DataOwnerPushStamp): boolean {
  const current = storePorts().getOwnerStamp();
  return current.dataOwnerId === owner.dataOwnerId && current.ownerGeneration === owner.ownerGeneration;
}

function stampOwner(owner: DataOwnerPushStamp, meta: WorktreeMeta, previous?: WorktreeMeta): WorktreeMeta {
  const ownerId = owner.dataOwnerId;
  if (!isCurrentOwner(owner)
    || (previous?.ownerStamp && previous.ownerStamp.dataOwnerId !== ownerId)
    || (meta.ownerStamp && meta.ownerStamp.dataOwnerId !== ownerId)) {
    throw new Error('Worktree ownership changed before registry write');
  }
  return ownerId ? { ...meta, ownerStamp: { dataOwnerId: ownerId } } : meta;
}

export interface WorktreeStoreSetOptions {
  syncDb?: boolean;
  owner?: DataOwnerPushStamp;
  assertWriteAllowed?: () => void;
  syncWorktreePath?: (sessionId: string, worktreePath: string | null) => Promise<void>;
  expectedGeneration?: string | null;
}

export function captureOwnerStamp(): DataOwnerPushStamp {
  return storePorts().getOwnerStamp();
}

let ports: WorktreeStorePorts | null = null;
let setWorktreePathInDb: (sessionId: string, worktreePath: string | null) => Promise<void> = async () => {
  throw new Error('Worktree DB synchronization is not configured');
};

export function configureWorktreeStoreDbSync(
  next: (sessionId: string, worktreePath: string | null) => Promise<void>,
): void {
  setWorktreePathInDb = next;
}

export function configureWorktreeStorePorts(next: WorktreeStorePorts): void {
  ports = next;
}

function storePorts(): WorktreeStorePorts {
  if (!ports) throw new Error('Worktree store ports are not configured');
  return ports;
}

export function normalizeWorktreeRegistry(raw: unknown): Record<string, WorktreeMeta> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid worktree registry');
  return raw as Record<string, WorktreeMeta>;
}

function readMap(): Record<string, WorktreeMeta> {
  return normalizeWorktreeRegistry(storePorts().getStore().get('worktrees', {}));
}

function writeMap(map: Record<string, WorktreeMeta>, beforeWrite?: () => void): void {
  storePorts().getStore().set('worktrees', map, beforeWrite);
}

export function getAll(): WorktreeMeta[] {
  return Object.values(readMap());
}

export function getAllForRead(): WorktreeMeta[] {
  return Object.values(normalizeWorktreeRegistry(storePorts().getSnapshotStore().get('worktrees', {})));
}

export function get(sessionId: string): WorktreeMeta | null {
  if (!sessionId) return null;
  return readMap()[sessionId] ?? null;
}

export function getAllPaths(): string[] {
  return getAll().flatMap((m) => (
    m.quarantinePath ? [m.path, m.quarantinePath] : [m.path]
  ));
}

function readPendingSafeDirectoryCleanups(): string[] {
  const raw = storePorts().getCleanupStore().get('pending', []);
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is string => typeof p === 'string' && p.length > 0);
}

function pendingSafeDirectoryCleanupLockPath(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return path.join(os.tmpdir(), `cindy-git-safe-directory-cleanup-${uid}.lock`);
}

export function getPendingSafeDirectoryCleanups(): string[] {
  return readPendingSafeDirectoryCleanups();
}

export async function addPendingSafeDirectoryCleanups(paths: readonly string[]): Promise<void> {
  const unique = [...new Set(paths)].filter((p) => p && p.length > 0);
  if (unique.length === 0) return;
  await withCrossProcessLock(
    pendingSafeDirectoryCleanupLockPath(),
    { label: 'git-safe-directory-cleanup', waitMs: 1_000 },
    async (status) => {
      if (!status.held) {
        throw new Error('could not acquire the safe.directory cleanup queue lock');
      }
      const existing = new Set(readPendingSafeDirectoryCleanups());
      let changed = false;
      for (const p of unique) {
        if (!existing.has(p)) {
          existing.add(p);
          changed = true;
        }
      }
      if (changed) storePorts().getCleanupStore().set('pending', [...existing]);
    },
  );
}

export async function removePendingSafeDirectoryCleanups(paths: readonly string[]): Promise<void> {
  const toRemove = new Set(paths);
  if (toRemove.size === 0) return;
  await withCrossProcessLock(
    pendingSafeDirectoryCleanupLockPath(),
    { label: 'git-safe-directory-cleanup', waitMs: 1_000 },
    async (status) => {
      if (!status.held) {
        throw new Error('could not acquire the safe.directory cleanup queue lock');
      }
      const current = readPendingSafeDirectoryCleanups();
      const next = current.filter((p) => !toRemove.has(p));
      if (next.length !== current.length) storePorts().getCleanupStore().set('pending', next);
    },
  );
}

export async function set(
  sessionId: string,
  meta: WorktreeMeta,
  beforeMutation?: () => void | Promise<void>,
  options?: WorktreeStoreSetOptions,
): Promise<void> {
  if (!sessionId) throw new Error('worktreeStore.set: sessionId is required');
  const owner = options?.owner ?? storePorts().getOwnerStamp();
  const expected = options?.expectedGeneration;
  await mutateRegistry(
    (map) => { map[sessionId] = stampOwner(owner, meta, registeredMeta(map, sessionId)); },
    beforeMutation,
    {
      assertWriteAllowed: options?.assertWriteAllowed,
      assertRegistry: expected === undefined ? undefined : (map) => {
        const previous = registeredMeta(map, sessionId);
        if (expected === null ? previous !== undefined : previous?.generation !== expected) {
          throw new Error('Worktree registration changed before publication');
        }
      },
    },
  );
  if (options?.syncDb === false || !isCurrentOwner(owner)) return;
  options?.assertWriteAllowed?.();
  try {
    await (options?.syncWorktreePath ?? setWorktreePathInDb)(sessionId, meta.path);
  } catch (err) {
    log.warn(
      `[worktreeStore] DB sync failed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export async function del(
  sessionId: string,
  expected?: Pick<WorktreeMeta, 'path' | 'generation'>,
  beforeMutation?: () => void | Promise<void>,
  assertWriteAllowed?: () => void,
): Promise<void> {
  if (!sessionId) return;
  await mutateRegistry((map) => {
    const current = map[sessionId];
    if (expected && (!current || current.path !== expected.path || current.generation !== expected.generation)) return;
    delete map[sessionId];
  }, beforeMutation, { assertWriteAllowed });
}

export async function replace(
  previousSessionId: string,
  sessionId: string,
  meta: WorktreeMeta,
  expected?: WorktreeMeta,
  beforeMutation?: () => void | Promise<void>,
): Promise<void> {
  if (!sessionId) throw new Error('worktreeStore.replace: sessionId is required');
  const owner = storePorts().getOwnerStamp();
  await mutateRegistry((map) => {
    const previous = map[previousSessionId];
    if (!owner.dataOwnerId || previous?.ownerStamp?.dataOwnerId !== owner.dataOwnerId) {
      throw new Error('Worktree ownership changed during transfer');
    }
    if ((expected && JSON.stringify(previous) !== JSON.stringify(expected))
      || (previousSessionId !== sessionId && map[sessionId])) {
      throw new Error('Worktree ownership changed during transfer');
    }
    const stamped = stampOwner(owner, meta, previous);
    if (previousSessionId && previousSessionId !== sessionId) delete map[previousSessionId];
    map[sessionId] = stamped;
  }, beforeMutation);
  if (!isCurrentOwner(owner)) return;
  try {
    await setWorktreePathInDb(sessionId, meta.path);
  } catch (err) {
    log.warn(
      `[worktreeStore] DB sync failed for session ${sessionId}:`,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export interface RelocatedWorktreeRepo {
  oldBaseRepo: string;
  nextBaseRepo: string;
}

export interface RelocateWorktreePathsResult {
  updatedCount: number;
  relocatedRepos: RelocatedWorktreeRepo[];
  nestedReposUnderNextBase: string[];
}

export interface RelocateWorktreePathsOptions {
  owner?: DataOwnerPushStamp;
  assertWriteAllowed?: () => void;
}

function isWindowsComparablePath(candidate: string, reference: string): boolean {
  return process.platform === 'win32' || isWindowsPathLike(candidate) || isWindowsPathLike(reference);
}

export function normalizeOldRelocationPrefixes(
  oldPrefixes: readonly string[],
  nextNormalizedBase: string,
): string[] {
  const dedupedPrefixes: string[] = [];
  const seenPrefixes = new Set<string>();
  for (const prefix of oldPrefixes) {
    const normalized = normalizeWorkingDirForStorage(prefix);
    if (!normalized) continue;
    const windows = isWindowsComparablePath(normalized, nextNormalizedBase);
    if (workingDirEquals(normalized, nextNormalizedBase, { windows })) continue;
    const key = workingDirComparisonKey(normalized, { windows }) ?? normalized;
    if (seenPrefixes.has(key)) continue;
    seenPrefixes.add(key);
    dedupedPrefixes.push(normalized);
  }
  dedupedPrefixes.sort((a, b) => b.length - a.length);
  return dedupedPrefixes;
}

export function isStrictlyUnderNormalizedBase(candidate: string, normalizedBase: string): boolean {
  const normalized = normalizeWorkingDirForStorage(candidate);
  if (!normalized) return false;
  const windows = isWindowsComparablePath(normalized, normalizedBase);
  if (normalizedBase.endsWith('/')) {
    return (
      normalized.length > normalizedBase.length &&
      workingDirEquals(normalized.slice(0, normalizedBase.length), normalizedBase, { windows })
    );
  }
  return (
    normalized.length > normalizedBase.length + 1 &&
    normalized[normalizedBase.length] === '/' &&
    workingDirEquals(normalized.slice(0, normalizedBase.length), normalizedBase, { windows })
  );
}

export function rewriteRelocatedPath(
  rawValue: string,
  oldNormalizedPrefixes: readonly string[],
  nextNormalizedBase: string,
): string | null {
  const normalized = normalizeWorkingDirForStorage(rawValue);
  if (!normalized) return null;
  for (const oldPrefix of oldNormalizedPrefixes) {
    const windows = isWindowsComparablePath(normalized, oldPrefix);
    let suffix: string | null = null;
    if (workingDirEquals(normalized, oldPrefix, { windows })) {
      suffix = '';
    } else if (oldPrefix.endsWith('/')) {
      if (
        normalized.length > oldPrefix.length &&
        workingDirEquals(normalized.slice(0, oldPrefix.length), oldPrefix, { windows })
      ) {
        suffix = `/${normalized.slice(oldPrefix.length)}`;
      }
    } else if (
      normalized.length > oldPrefix.length &&
      normalized[oldPrefix.length] === '/' &&
      workingDirEquals(normalized.slice(0, oldPrefix.length), oldPrefix, { windows })
    ) {
      suffix = normalized.slice(oldPrefix.length);
    }
    if (suffix === null) continue;
    const baseWithoutTrailingSlash =
      nextNormalizedBase.length > 1 && nextNormalizedBase.endsWith('/')
        ? nextNormalizedBase.slice(0, -1)
        : nextNormalizedBase;
    const nextPosix = suffix ? `${baseWithoutTrailingSlash}${suffix}` : nextNormalizedBase;
    const formatted =
      isWindowsPathLike(rawValue) && rawValue.includes('\\')
        ? nextPosix.replace(/\//g, '\\')
        : nextPosix;
    return formatted === rawValue ? null : formatted;
  }
  return null;
}

function computeRelocatedWorktreeMap(
  map: Record<string, WorktreeMeta>,
  oldNormalizedPrefixes: readonly string[],
  nextNormalizedBase: string,
  ownerId: string | null,
): {
  nextMap: Record<string, WorktreeMeta>;
  updatedCount: number;
  relocatedRepos: RelocatedWorktreeRepo[];
  nestedReposUnderNextBase: string[];
} {
  const nextMap: Record<string, WorktreeMeta> = { ...map };
  let updatedCount = 0;
  const relocatedRepos: RelocatedWorktreeRepo[] = [];
  const seenRepos = new Set<string>();
  const nestedReposUnderNextBase: string[] = [];
  const seenNested = new Set<string>();
  const recordNestedIfApplicable = (baseRepo: string) => {
    if (!isStrictlyUnderNormalizedBase(baseRepo, nextNormalizedBase)) return;
    const windows = isWindowsComparablePath(baseRepo, nextNormalizedBase);
    const key = workingDirComparisonKey(baseRepo, { windows }) ?? baseRepo;
    if (seenNested.has(key)) return;
    seenNested.add(key);
    nestedReposUnderNextBase.push(baseRepo);
  };
  for (const [sessionId, meta] of Object.entries(map)) {
    if (!meta || typeof meta !== 'object') continue;
    if (ownerId && meta.ownerStamp?.dataOwnerId && meta.ownerStamp.dataOwnerId !== ownerId) {
      continue;
    }
    const nextBaseRepo = rewriteRelocatedPath(meta.baseRepo, oldNormalizedPrefixes, nextNormalizedBase);
    const nextPath = rewriteRelocatedPath(meta.path, oldNormalizedPrefixes, nextNormalizedBase);
    const nextQuarantinePath =
      typeof meta.quarantinePath === 'string'
        ? rewriteRelocatedPath(meta.quarantinePath, oldNormalizedPrefixes, nextNormalizedBase)
        : null;
    recordNestedIfApplicable(nextBaseRepo ?? meta.baseRepo);
    if (nextBaseRepo === null && nextPath === null && nextQuarantinePath === null) continue;
    nextMap[sessionId] = {
      ...meta,
      ...(nextBaseRepo !== null ? { baseRepo: nextBaseRepo } : {}),
      ...(nextPath !== null ? { path: nextPath } : {}),
      ...(nextQuarantinePath !== null ? { quarantinePath: nextQuarantinePath } : {}),
    };
    updatedCount += 1;
    if (nextBaseRepo !== null) {
      const windows = isWindowsComparablePath(meta.baseRepo, nextBaseRepo);
      const repoKey = `${workingDirComparisonKey(meta.baseRepo, { windows }) ?? meta.baseRepo}\0${workingDirComparisonKey(nextBaseRepo, { windows }) ?? nextBaseRepo}`;
      if (!seenRepos.has(repoKey)) {
        seenRepos.add(repoKey);
        relocatedRepos.push({ oldBaseRepo: meta.baseRepo, nextBaseRepo });
      }
    }
  }
  return { nextMap, updatedCount, relocatedRepos, nestedReposUnderNextBase };
}

function assertMapHasNoRelocationConflicts(
  map: Record<string, WorktreeMeta>,
  oldNormalizedPrefixes: readonly string[],
  nextNormalizedBase: string,
  ownerId: string | null,
): void {
  const unrelocatedByPathKey = new Map<string, string>();
  const relocatedTargets: Array<{ sessionId: string; pathKey: string }> = [];
  for (const [sessionId, meta] of Object.entries(map)) {
    if (!meta || typeof meta !== 'object') continue;
    const isForeignOwner = Boolean(
      ownerId && meta.ownerStamp?.dataOwnerId && meta.ownerStamp.dataOwnerId !== ownerId,
    );
    const rewrittenPath = isForeignOwner
      ? null
      : rewriteRelocatedPath(meta.path, oldNormalizedPrefixes, nextNormalizedBase);
    const effectivePath = normalizeWorkingDirForStorage(rewrittenPath ?? meta.path);
    if (!effectivePath) continue;
    const windows = isWindowsComparablePath(effectivePath, nextNormalizedBase);
    const pathKey = workingDirComparisonKey(effectivePath, { windows }) ?? effectivePath;
    if (rewrittenPath !== null) {
      relocatedTargets.push({ sessionId, pathKey });
    } else if (!unrelocatedByPathKey.has(pathKey)) {
      unrelocatedByPathKey.set(pathKey, sessionId);
    }
  }
  const seenRelocated = new Map<string, string>();
  for (const { sessionId, pathKey } of relocatedTargets) {
    const existingUnrelocated = unrelocatedByPathKey.get(pathKey);
    if (existingUnrelocated && existingUnrelocated !== sessionId) {
      throw new Error('RETAINED_WORKTREE_REGISTRY_CONFLICT');
    }
    const existingRelocated = seenRelocated.get(pathKey);
    if (existingRelocated && existingRelocated !== sessionId) {
      throw new Error('RETAINED_WORKTREE_REGISTRY_CONFLICT');
    }
    seenRelocated.set(pathKey, sessionId);
  }
}

export function assertNoRelocationConflicts(
  oldPrefixes: readonly string[],
  nextBaseDir: string,
  options?: Pick<RelocateWorktreePathsOptions, 'owner'>,
): void {
  const nextNormalizedBase = normalizeWorkingDirForStorage(nextBaseDir);
  if (!nextNormalizedBase) return;
  const dedupedPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, nextNormalizedBase);
  if (dedupedPrefixes.length === 0) return;
  const owner = options?.owner ?? storePorts().getOwnerStamp();
  const snapshot = normalizeWorktreeRegistry(storePorts().getSnapshotStore().get('worktrees', {}));
  assertMapHasNoRelocationConflicts(snapshot, dedupedPrefixes, nextNormalizedBase, owner.dataOwnerId);
}

export async function relocatePaths(
  oldPrefixes: readonly string[],
  nextBaseDir: string,
  options?: RelocateWorktreePathsOptions,
): Promise<RelocateWorktreePathsResult> {
  const nextNormalizedBase = normalizeWorkingDirForStorage(nextBaseDir);
  if (!nextNormalizedBase) {
    return { updatedCount: 0, relocatedRepos: [], nestedReposUnderNextBase: [] };
  }
  const dedupedPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, nextNormalizedBase);
  if (dedupedPrefixes.length === 0) {
    return { updatedCount: 0, relocatedRepos: [], nestedReposUnderNextBase: [] };
  }

  const owner = options?.owner ?? storePorts().getOwnerStamp();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  let result: RelocateWorktreePathsResult = {
    updatedCount: 0,
    relocatedRepos: [],
    nestedReposUnderNextBase: [],
  };
  await withCrossProcessLock(
    path.join(os.tmpdir(), `cindy-worktree-registry-${uid}.lock`),
    { label: 'worktree-registry', beforeAttempt: options?.assertWriteAllowed },
    async (status) => {
      if (!status.held) throw new Error('worktree registry is busy');
      options?.assertWriteAllowed?.();
      if (!isCurrentOwner(owner)) {
        throw new Error('Worktree ownership changed before registry write');
      }
      const snapshot = normalizeWorktreeRegistry(storePorts().getSnapshotStore().get('worktrees', {}));
      const preview = computeRelocatedWorktreeMap(
        snapshot,
        dedupedPrefixes,
        nextNormalizedBase,
        owner.dataOwnerId,
      );
      if (preview.updatedCount === 0) {
        result = {
          updatedCount: 0,
          relocatedRepos: [],
          nestedReposUnderNextBase: preview.nestedReposUnderNextBase,
        };
        return;
      }
      options?.assertWriteAllowed?.();
      if (!isCurrentOwner(owner)) {
        throw new Error('Worktree ownership changed before registry write');
      }
      const liveMap = readMap();
      assertMapHasNoRelocationConflicts(liveMap, dedupedPrefixes, nextNormalizedBase, owner.dataOwnerId);
      const applied = computeRelocatedWorktreeMap(
        liveMap,
        dedupedPrefixes,
        nextNormalizedBase,
        owner.dataOwnerId,
      );
      if (applied.updatedCount === 0) {
        result = {
          updatedCount: 0,
          relocatedRepos: [],
          nestedReposUnderNextBase: applied.nestedReposUnderNextBase,
        };
        return;
      }
      writeMap(applied.nextMap, options?.assertWriteAllowed);
      result = {
        updatedCount: applied.updatedCount,
        relocatedRepos: applied.relocatedRepos,
        nestedReposUnderNextBase: applied.nestedReposUnderNextBase,
      };
    },
  );
  return result;
}

interface RegistryWriteGuards {
  assertWriteAllowed?: () => void;
  assertRegistry?: (map: Record<string, WorktreeMeta>) => void;
}

function registeredMeta(map: Record<string, WorktreeMeta>, sessionId: string): WorktreeMeta | undefined {
  return Object.hasOwn(map, sessionId) ? map[sessionId] : undefined;
}

async function mutateRegistry(
  mutate: (map: Record<string, WorktreeMeta>) => void,
  beforeMutation?: () => void | Promise<void>,
  guards: RegistryWriteGuards = {},
): Promise<void> {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const admittedMap = (): Record<string, WorktreeMeta> => {
    guards.assertWriteAllowed?.();
    const map = readMap();
    guards.assertRegistry?.(map);
    return map;
  };
  await withCrossProcessLock(path.join(os.tmpdir(), `cindy-worktree-registry-${uid}.lock`),
    { label: 'worktree-registry', beforeAttempt: guards.assertWriteAllowed }, async (status) => {
      if (!status.held) throw new Error('worktree registry is busy');
      if (beforeMutation) {
        guards.assertWriteAllowed?.();
        guards.assertRegistry?.(normalizeWorktreeRegistry(storePorts().getSnapshotStore().get('worktrees', {})));
        const pending = beforeMutation();
        if (pending) await pending;
      }
      const map = admittedMap();
      mutate(map);
      writeMap(map, guards.assertWriteAllowed);
    });
}
