import os from 'node:os';
import path from 'node:path';

import type { WorktreeMeta } from './types';
import { createLogger } from '../logger';
import { withCrossProcessLock } from '../device-link/crossProcessLock';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';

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
