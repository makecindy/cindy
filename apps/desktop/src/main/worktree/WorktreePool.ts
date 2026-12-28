import { randomUUID } from 'node:crypto';
import { checkpointWorktreeForReuse, recycleManagedWorktree } from './managedRecycle';
import { withWorktreeResourceLock } from './resourceLock';
import { readRecycleRecord } from './recycleJournal';
import { hasRecordedRecovery, restoreRecordedWorktree } from './restoreRecovery';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import path from 'node:path';
import fs from 'node:fs/promises';

import { gitExec } from './gitExec';
import { gitExecSettledWrite } from './gitExecSettledWrite';
import { fetchRemoteBranchDetailed, NET_TOTAL_BUDGET_MS } from './freshBase';
import type { WorktreeBaseStaleInfo } from '../../shared/worktreeBaseRefresh.js';
import { isWorktreeDirty } from './dirty';
import { copyClaudeSiviDirs } from './WorktreeManager';
import * as WorktreeManager from './WorktreeManager';
import { applyWorktreeIncludeFile } from './includePatternsEngine';
import {
  hasLiveSessionReference,
  loadLiveSessionPathKeys,
  type LiveSessionPathKeys,
} from './liveSessionRefs';
import { getBranchName } from './nameGenerator';
import { hasKeepSentinel } from './safety';
import * as store from './worktreeStore';
import { createLogger } from '../logger';
import { getActiveDataOwnerPushStamp } from '../appSessionState';

import type { CreateWorktreeReq, CreateWorktreeResp, WorktreeMeta } from './types';

const log = createLogger('WorktreePool');

const MAX_WORKTREES = 5;

interface PoolEntry {
  meta: WorktreeMeta;
}

const pool = new Map<string, PoolEntry>();
const inflight = new Set<string>();

function repoKey(baseRepo: string, ownerId: string): string {
  return JSON.stringify([ownerId, path.resolve(baseRepo)]);
}

function matchesPoolOwner(meta: WorktreeMeta, ownerId: string | null): boolean {
  return Boolean(ownerId && meta.ownerStamp?.dataOwnerId === ownerId);
}

export async function acquireWorktree(
  req: CreateWorktreeReq,
  opts?: {
    sourceFetchAlreadyAttempted?: boolean;
  },
): Promise<CreateWorktreeResp> {
  const ownerId = getActiveDataOwnerPushStamp().dataOwnerId;
  if (!ownerId) return WorktreeManager.createWorktree(req);
  const key = repoKey(req.baseRepo, ownerId);
  inflight.add(key);
  try {
    const entry = pool.get(key);

    if (entry && matchesPoolOwner(entry.meta, ownerId)) {
      pool.delete(key);

      let checkpointed = false;
      let checkedOutNewBranch = false;
      let newBranch: string | undefined;
      try {
        const resolvedName = await WorktreeManager.resolveAvailableWorktreeName(
          entry.meta.baseRepo,
          req.name,
        );
        const branchName = getBranchName(resolvedName);
        newBranch = branchName;
        return await withWorktreeResourceLock(entry.meta.path, () => withLegacyWorktreeRuntimeGuard(async (legacyGuardHeld) => {
          const refs = await loadLiveSessionPathKeys({ contextPath: entry.meta.path });
          if (hasKeepSentinel(entry.meta.path) || hasLiveSessionReference(entry.meta, refs)) throw new Error('pooled worktree is in use');
          const poolFetchStale = await resetWorktree(
            entry.meta.path,
            entry.meta.baseRepo,
            req.sourceBranch,
            branchName,
            opts,
            async () => {
              if (getActiveDataOwnerPushStamp().dataOwnerId !== ownerId) throw new Error('Worktree ownership changed during reuse');
              await checkpointWorktreeForReuse(entry.meta);
              checkpointed = true;
              if (!legacyGuardHeld()) throw new Error('runtime evidence unavailable');
            },
            () => { checkedOutNewBranch = true; },
          );

          const rawBaseStale = req.baseStale ?? poolFetchStale ?? undefined;
          let resolvedBaseStale = rawBaseStale;
          if (rawBaseStale && !rawBaseStale.baseCommit) {
            let headCommit: string | undefined;
            try {
              const out = await gitExec(['rev-parse', '--verify', 'HEAD^{commit}'], entry.meta.path);
              headCommit = out?.stdout?.trim() || undefined;
            } catch {
              headCommit = undefined;
            }
            if (headCommit) {
              resolvedBaseStale = { ...rawBaseStale, baseCommit: headCommit };
            }
          }
          const { baseStale: _prevBaseStale, ...baseEntry } = entry.meta;
          const meta: WorktreeMeta = {
            ...baseEntry,
            sessionId: req.sessionId,
            name: resolvedName,
            branch: branchName,
            sourceBranch: req.sourceBranch,
            createdAt: new Date().toISOString(),
            generation: randomUUID(),
            ...(resolvedBaseStale ? { baseStale: resolvedBaseStale } : {}),
          };
          await store.replace(entry.meta.sessionId, req.sessionId, meta, entry.meta);

          log.info(
            `[WorktreePool] reusing pooled worktree at ${meta.path} for session ${req.sessionId}`,
          );
          return { ok: true as const, meta };
        }));
      } catch (err) {
        if (checkpointed) {
          try {
            if (checkedOutNewBranch && newBranch) {
              await withWorktreeResourceLock(
                entry.meta.path,
                () => rollbackFailedReuse(entry.meta, newBranch!),
              );
            }
            const restored = await restoreRecordedWorktree(entry.meta.sessionId, entry.meta.path);
            if (!restored) {
              log.warn('[WorktreePool] failed reuse could not restore its checkpoint', {
                sessionId: entry.meta.sessionId,
              });
            }
          } catch (restoreError) {
            log.warn('[WorktreePool] restoring failed reuse checkpoint threw', {
              sessionId: entry.meta.sessionId,
              error: restoreError instanceof Error ? restoreError.message : String(restoreError),
            });
          }
        }
        log.warn(
          '[WorktreePool] resetWorktree failed, falling back to fresh creation:',
          err instanceof Error ? err.message : String(err),
        );
        log.warn('[WorktreePool] preserving failed reuse for recovery', { sessionId: entry.meta.sessionId });
      }
    }

    if (getActiveDataOwnerPushStamp().dataOwnerId !== ownerId) {
      return { ok: false, error: { kind: 'permission-denied', message: '账号已切换，请重新创建工作树' } };
    }
    return WorktreeManager.createWorktree(req);
  } finally {
    inflight.delete(key);
  }
}

async function rollbackFailedReuse(meta: WorktreeMeta, newBranch: string): Promise<void> {
  const record = await readRecycleRecord(meta.path, meta.sessionId);
  const snapshot = record?.snapshot;
  if (!snapshot) return;
  if (snapshot.headRef) {
    await gitExecSettledWrite(['checkout', snapshot.headRef.slice('refs/heads/'.length)], meta.path);
  } else {
    await gitExecSettledWrite(['checkout', '--detach', snapshot.head], meta.path);
  }
  const oldBranch = snapshot.headRef?.slice('refs/heads/'.length);
  if (oldBranch !== newBranch) {
    await gitExec(['branch', '-D', newBranch], meta.path);
  }
}

async function resetWorktree(
  worktreePath: string,
  baseRepo: string,
  sourceBranch: string,
  newBranch: string,
  opts?: { sourceFetchAlreadyAttempted?: boolean },
  beforeReset?: () => Promise<void>,
  onBranchCreated?: () => void,
): Promise<WorktreeBaseStaleInfo | null> {
  if (await isWorktreeDirty(worktreePath)) {
    throw new Error(`[WorktreePool] BUG: attempted to reset dirty worktree at ${worktreePath}`);
  }

  let fetchStale: WorktreeBaseStaleInfo | null = null;
  const remoteBranch = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(sourceBranch)?.[1];
  if (!opts?.sourceFetchAlreadyAttempted && remoteBranch !== undefined) {
    const fetchResult = await fetchRemoteBranchDetailed(
      baseRepo,
      'origin',
      remoteBranch,
      NET_TOTAL_BUDGET_MS,
      `refs/remotes/origin/${remoteBranch}`,
    );
    if (fetchResult.outcome !== 'fetched') {
      fetchStale = fetchResult.staleBase;
    }
  }

  await beforeReset?.();

  await gitExecSettledWrite(['checkout', '--no-track', '-b', newBranch, sourceBranch], worktreePath);
  onBranchCreated?.();

  await gitExecSettledWrite(['reset', '--hard', sourceBranch], worktreePath);

  await gitExec(['clean', '-fdx'], worktreePath);

  await copyClaudeSiviDirs(baseRepo, worktreePath);

  try {
    await applyWorktreeIncludeFile(baseRepo, worktreePath);
  } catch (err) {
    log.warn(
      '[WorktreePool] applyWorktreeIncludeFile failed (non-fatal):',
      err instanceof Error ? err.message : String(err),
    );
  }
  return fetchStale;
}

export async function releaseWorktree(sessionId: string): Promise<'pooled' | 'preserved' | false> {
  const ownerId = getActiveDataOwnerPushStamp().dataOwnerId;
  const meta = store.get(sessionId);
  if (!ownerId || !meta?.ephemeral) return false;
  if (!matchesPoolOwner(meta, ownerId)) return 'preserved';

  try {
    await fs.access(meta.path);
  } catch {
    return false;
  }

  const key = repoKey(meta.baseRepo, ownerId);

  if (inflight.has(key)) return 'preserved';

  if (hasKeepSentinel(meta.path)) {
    log.info(`[WorktreePool] worktree at ${meta.path} has .worktree-keep sentinel, preserving`);
    return 'preserved';
  }

  if (await isWorktreeDirty(meta.path)) {
    log.warn(`[WorktreePool] worktree at ${meta.path} has uncommitted changes, preserving`);
    return 'preserved';
  }

  const liveSessionPathKeys = await loadLiveSessionPathKeys({ contextPath: meta.path });
  if (hasLiveSessionReference(meta, liveSessionPathKeys)) {
    logPreservedLiveSessionWorktree(meta);
    return 'preserved';
  }

  for (let existing = pool.get(key); existing; existing = pool.get(key)) {
    if (getActiveDataOwnerPushStamp().dataOwnerId !== ownerId) return 'preserved';
    if (existing.meta.sessionId === meta.sessionId) return 'pooled';
    pool.delete(key);
    if (hasLiveSessionReference(existing.meta, liveSessionPathKeys)) {
      logPreservedLiveSessionWorktree(existing.meta);
    } else {
      const drained = await drainEntry(existing.meta)
        .then(() => true)
        .catch(() => false);
      if (drained) {
        await store.del(existing.meta.sessionId);
      }
    }
  }

  if (inflight.has(key) || getActiveDataOwnerPushStamp().dataOwnerId !== ownerId) return 'preserved';
  pool.set(key, { meta });
  log.info(`[WorktreePool] pooled worktree at ${meta.path}`);

  await evictIfOverLimit(ownerId, liveSessionPathKeys);

  return 'pooled';
}

async function evictIfOverLimit(ownerId: string, liveSessionPathKeys?: LiveSessionPathKeys): Promise<void> {
  const ownedEntries = () => store.getAll().filter(meta => matchesPoolOwner(meta, ownerId));
  if (ownedEntries().length <= MAX_WORKTREES) return;

  const liveRefs =
    liveSessionPathKeys === undefined ? await loadLiveSessionPathKeys() : liveSessionPathKeys;

  while (getActiveDataOwnerPushStamp().dataOwnerId === ownerId) {
    const entries = ownedEntries();
    if (entries.length <= MAX_WORKTREES) break;
    const candidate = await findOldestCleanCandidate(entries, ownerId, liveRefs);
    if (!candidate) break;

    const drained = await drainEntry(candidate)
      .then(() => true)
      .catch(() => false);
    if (drained) await store.del(candidate.sessionId);
    else break;
  }
}

async function findOldestCleanCandidate(
  entries: WorktreeMeta[],
  ownerId: string,
  liveSessionPathKeys: LiveSessionPathKeys,
): Promise<WorktreeMeta | null> {
  const sorted = entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  for (const meta of sorted) {
    if (!meta.ephemeral) continue;

    const key = repoKey(meta.baseRepo, ownerId);
    if (pool.has(key) && pool.get(key)!.meta.sessionId === meta.sessionId) continue;

    if (hasLiveSessionReference(meta, liveSessionPathKeys)) continue;

    try {
      await fs.access(meta.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      return meta;
    }

    if (hasKeepSentinel(meta.path)) continue;

    if (await isWorktreeDirty(meta.path)) continue;

    return meta;
  }
  return null;
}

async function drainEntry(meta: WorktreeMeta): Promise<void> {
  const removed = await recycleManagedWorktree(meta, {
    canRemove: async () => {
      if (!matchesPoolOwner(meta, getActiveDataOwnerPushStamp().dataOwnerId)) return false;
      if (!meta.ephemeral || hasLiveSessionReference(meta, await loadLiveSessionPathKeys({ contextPath: meta.path }))) return false;
      try { await fs.lstat(meta.path); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
        return false;
      }
      const recovery = await readRecycleRecord(meta.path);
      return recovery?.phase === 'removing' && hasRecordedRecovery(recovery)
        || !(await isWorktreeDirty(meta.path));
    },
  });
  if (!removed) throw new Error('pooled worktree was preserved');
}

function logPreservedLiveSessionWorktree(meta: WorktreeMeta): void {
  log.info(`[WorktreePool] preserved live session worktree at ${meta.path}`);
}

export async function drainOne(baseRepo: string): Promise<void> {
  const ownerId = getActiveDataOwnerPushStamp().dataOwnerId;
  if (!ownerId) return;
  const key = repoKey(baseRepo, ownerId);
  const entry = pool.get(key);
  if (!entry) return;
  pool.delete(key);
  await drainEntry(entry.meta);
  await store.del(entry.meta.sessionId);
}

export function parkAll(): void {
  pool.clear();
}

export async function recoverPool(): Promise<void> {
  const ownerId = getActiveDataOwnerPushStamp().dataOwnerId;
  if (!ownerId) return;
  const all = store.getAll();
  const liveSessionPathKeys = await loadLiveSessionPathKeys();

  const sorted = all.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  for (const meta of sorted) {
    if (getActiveDataOwnerPushStamp().dataOwnerId !== ownerId) return;
    if (!meta.ephemeral || !matchesPoolOwner(meta, ownerId) || hasLiveSessionReference(meta, liveSessionPathKeys)) continue;
    try {
      await fs.access(meta.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      log.info(`[WorktreePool] stale store entry removed: ${meta.path}`);
      await drainEntry(meta).catch(() => undefined);
      continue;
    }

    if (hasKeepSentinel(meta.path)) {
      log.info(
        `[WorktreePool] preserved sentinel worktree at ${meta.path} (session ${meta.sessionId})`,
      );
      continue;
    }

    const dirty = await isWorktreeDirty(meta.path);
    if (dirty) {
      log.warn(
        `[WorktreePool] preserved dirty worktree at ${meta.path} (session ${meta.sessionId})`,
      );
      continue;
    }

    if (meta.ephemeral) {
      if (getActiveDataOwnerPushStamp().dataOwnerId !== ownerId) return;
      const key = repoKey(meta.baseRepo, ownerId);
      if (!pool.has(key)) {
        if (hasLiveSessionReference(meta, liveSessionPathKeys)) {
          logPreservedLiveSessionWorktree(meta);
        } else {
          pool.set(key, { meta });
          log.info(`[WorktreePool] recovered pooled worktree at ${meta.path}`);
        }
      } else {
        if (hasLiveSessionReference(meta, liveSessionPathKeys)) {
          logPreservedLiveSessionWorktree(meta);
        } else {
          const drained = await drainEntry(meta)
            .then(() => true)
            .catch(() => false);
          if (drained) await store.del(meta.sessionId);
        }
      }
    }
  }

  await evictIfOverLimit(ownerId, liveSessionPathKeys);
}
