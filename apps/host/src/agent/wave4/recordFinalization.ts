import { resolve as resolvePath } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { compactSessionToolResults } from '../../../../desktop/src/main/localDb/toolResultCompactionCore.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { readSessionWorktreeResources } from '../../../../desktop/src/main/localDb/ipc/sessionWorkingDirMove.js';
import {
  listRecycleRecords,
  worktreeGeneration,
  writeRecycleRecord,
  type WorktreeRecycleRecord,
} from '../../../../desktop/src/main/worktree/recycleJournal.js';
import { recyclePolicy } from '../../../../desktop/src/main/worktree/recyclePolicy.js';
import { resolveRetainedWorktreeKey, worktreeResourceId } from '../../../../desktop/src/main/worktree/resourceLock.js';
import { cancelWorktreeDependencyPrep } from '../../../../desktop/src/main/worktree/dependencyPrepCore.js';
import { getForRead } from '../../../../desktop/src/main/worktree/worktreeStore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import { withSendToSessionLock } from '../../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { startHostSharedTasks } from '../../assembly/shared-tasks-stage5.js';
import type { createHostOrca } from '../orca.js';
import type { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { publishDeletedSideChat } from '../session-update.js';
import { createRecordEffects, type RecordEffectSources } from './recordEffects.js';
import type { captureRecordRecycle } from './recordRecycle.js';
import { createSessionRecordExecutionRuntime, type SessionRecordLifecycle, type SessionRecordRuntimePorts } from './sessionRecordExecutionRuntime.js';

type Check = () => void;
type Channel = Parameters<typeof captureRecordRecycle>[3];
type Request = Parameters<ReturnType<typeof createSessionRecordExecutionRuntime>>[1];
type Checkout = NonNullable<ReturnType<ReturnType<typeof captureRecordRecycle>['prepare']>>;
type RetainedEntry = { path: string; verify(): Promise<() => Promise<void>> };
type PrepIdentity = { path: string; ownerId: string; generation: string };
const log = createLogger('host-record-finalization');

function normalizedAbsoluteKey(value: string): string {
  const absolute = resolvePath(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

export interface RecordFinalizationSources extends RecordEffectSources, Pick<SessionRecordRuntimePorts, 'current' | 'busy'> {
  worktrees: Pick<ReturnType<typeof createHostWorktreeLifecycle>, 'captureRecordRecycle'>;
  orca: Pick<ReturnType<typeof createHostOrca>, 'endTeam'>;
  shared: Pick<Awaited<ReturnType<typeof startHostSharedTasks>>, 'withSessionDeletion'> & {
    assertClosable?(id: string, check: Check): Promise<void>;
  };
  markManuallyRenamed(id: string): void;
  closeRuntime(id: string): Promise<unknown>;
  pinned(id: string): void;
  drainHistories(): Promise<void>;
  clearAttention(id: string, intent: 'explicit'): Promise<unknown>;
  softDelete(id: string, check: Check): Promise<void>;
}

export function createRecordFinalization(sources: RecordFinalizationSources) {
  const effects = createRecordEffects(sources);
  return function capture(channel: Channel, request: Request) {
    const original = sources.current();
    if (!original?.lease || request.origin !== 'document') throwIpcError('PRECONDITION_FAILED', 'Local record writer required');
    const { db, lease, ownerId, holdGeneration } = original;
    const recycler = sources.worktrees.captureRecordRecycle(sources, request, channel);
    const checkouts = new Map<string, { resources: string[]; checkout: Checkout | null }>();
    const requested = new Set<string>();
    const prepStops = new Map<string, Promise<void>>();
    function write() {
      binding.caller.assertAuthorized(channel);
      if (sources.current()?.holdGeneration !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Record writer changed');
      lease.assertCurrent();
    }
    async function prepare(id: string, check: Check, preserveFiles = false, childOfParent?: string,
      identities?: Map<string, PrepIdentity>): Promise<RetainedEntry | undefined> {
      check();
      await sources.shared.assertClosable?.(id, check);
      check();
      const resources = await readSessionWorktreeResources(db.drizzle, id);
      check();
      const checkout = recycler.prepare(id, resources, check);
      const registration = getForRead(id);
      const registrationOwner = registration?.ownerStamp?.dataOwnerId;
      if (identities && registration && registration.path && registration.generation &&
          registrationOwner === ownerId && !registration.pendingSessionTransfer) {
        identities.set(id, { path: registration.path, ownerId: registrationOwner, generation: registration.generation });
      }
      const retained = !checkout ? registration : null;
      checkouts.set(id, { resources, checkout });
      if (!retained) return;
      const inspect = async () => {
        const records = await listRecycleRecords('strict').catch(() => null);
        if (!records) throwIpcError('PRECONDITION_FAILED', 'Worktree recycle journal unavailable');
        check();
        const currentResources = await readSessionWorktreeResources(db.drizzle, id);
        check();
        const row = getForRead(id);
        if (!row || row.generation !== retained.generation || row.path !== retained.path || row.baseRepo !== retained.baseRepo ||
          currentResources.length !== resources.length || currentResources.some((value, index) => value !== resources[index]) ||
          recycler.prepare(id, resources, check, true))
          throwIpcError('PRECONDITION_FAILED', 'Worktree registration changed');
        const key = await resolveRetainedWorktreeKey(row.path).catch(() => normalizedAbsoluteKey(row.path));
        check();
        const targetId = worktreeResourceId(key);
        const generation = worktreeGeneration(row);
        const relevant = records.filter(record => record.id === targetId ||
          (record.meta.sessionId === id && record.generation === generation &&
            record.phase !== 'removed' && record.phase !== 'restored'));
        for (const record of relevant) {
          const completedRestore = record.phase === 'restored' && record.restoredGeneration === generation;
          if (!row.ownerStamp?.dataOwnerId || row.ownerStamp.dataOwnerId !== ownerId ||
            !record.meta.ownerStamp?.dataOwnerId || record.meta.ownerStamp.dataOwnerId !== ownerId ||
            record.id !== targetId || record.meta.sessionId !== id ||
            normalizedAbsoluteKey(record.meta.path) !== normalizedAbsoluteKey(row.path) ||
            normalizedAbsoluteKey(record.meta.baseRepo) !== normalizedAbsoluteKey(row.baseRepo) ||
            worktreeGeneration(record.meta) !== record.generation ||
            (record.generation !== generation && !completedRestore) ||
            record.phase === 'removing' || record.phase === 'restoring' ||
            (record.phase === 'removed' && record.restoredGeneration !== undefined))
            throwIpcError('PRECONDITION_FAILED', 'Worktree registration changed');
        }
        if (preserveFiles && (!row.ownerStamp?.dataOwnerId || row.ownerStamp.dataOwnerId !== ownerId))
          throwIpcError('PRECONDITION_FAILED', 'Worktree registration changed');
        const matching = relevant.filter(record => record.id === targetId);
        const active = matching.filter(record => !['removed', 'restored'].includes(record.phase));
        return { row, matching, active, key };
      };
      await inspect();
      const verify = async () => {
        if (childOfParent) {
          const [childRow] = await db.drizzle.select({
            parent: sessions.parentSessionId, source: sessions.source, promoted: sessions.sideChatPromoted, status: sessions.status,
          }).from(sessions).where(eq(sessions.id, id)).limit(1);
          check();
          if (!childRow || childRow.parent !== childOfParent || childRow.source !== 'side-chat' || childRow.promoted || childRow.status === 'deleted') return async () => {};
        } else {
          const [sessionRow] = await db.drizzle.select({ status: sessions.status })
            .from(sessions).where(eq(sessions.id, id)).limit(1);
          check();
          if (!sessionRow || sessionRow.status === 'deleted') return async () => {};
        }
        const { row, matching, active, key } = await inspect();
        const toKeep = active.filter(record =>
          recyclePolicy(record).state !== 'kept' || (preserveFiles && record.retryPolicy?.state !== 'kept'));
        return async () => {
          for (const record of toKeep) {
            const next: WorktreeRecycleRecord = {
              ...record,
              retryPolicy: { state: 'kept', failures: 0, failedWorkMs: 0 },
              reason: 'user-kept',
              attempts: 0,
              nextAttemptAt: 0,
            };
            delete next.discardRecovery;
            delete next.discardUnmerged;
            await writeRecycleRecord(next, undefined, check, check);
          }
          if (preserveFiles && active.length === 0 && !matching.some(record => record.phase === 'removed')) {
            const record: WorktreeRecycleRecord = {
              version: 1,
              id: worktreeResourceId(key),
              generation: worktreeGeneration(row),
              meta: row,
              requestedAt: new Date().toISOString(),
              phase: 'pending',
              attempts: 0,
              nextAttemptAt: 0,
              reason: 'user-kept',
              retryPolicy: { state: 'kept', failures: 0, failedWorkMs: 0 },
            };
            await writeRecycleRecord(record, undefined, check, check);
          }
        };
      };
      return { path: retained.path, verify };
    }
    function recycleFailed(id: string, check: Check) {
      check();
      log.warn('committed task worktree needs reconciliation', { sessionId: id });
    }
    function stopDependencyPrep(id: string, identity: PrepIdentity) {
      try {
        const done = cancelWorktreeDependencyPrep(identity.path, { ownerId: identity.ownerId, generation: identity.generation });
        if (!done) return;
        const previous = prepStops.get(id);
        const combined = previous ? Promise.all([previous, done]).then(() => {}) : done;
        prepStops.set(id, combined);
        void combined.catch(error => log.warn('failed to stop worktree dependency preparation', { sessionId: id, error }));
      } catch (error) {
        log.warn('failed to stop worktree dependency preparation', { sessionId: id, error });
      }
    }
    async function waitForPrepStop(id: string, check: Check) {
      const done = prepStops.get(id);
      if (!done) return;
      prepStops.delete(id);
      try { await done; } catch (error) {
        log.warn('worktree dependency preparation did not stop cleanly', { sessionId: id, error });
      }
      check();
    }
    const recycle: SessionRecordLifecycle['recycle'] = async (id, resources, disposition, check) => {
      check();
      try {
        const original = checkouts.get(id);
        if (!original || resources.some(path => !original.resources.includes(path))) {
          throw new Error('Worktree resources changed');
        }
        if (!original.checkout) return;
        await original.checkout.request(disposition);
        if (disposition !== 'keep') requested.add(id);
      } catch {
        requested.delete(id);
        recycleFailed(id, check);
      }
    };
    async function closeShared(id: string, check: Check) {
      check();
      await sources.shared.withSessionDeletion({ kind: 'document', owner: ownerId, assertCurrent: check }, id, async current => {
        current();
        check();
        const [row] = await db.drizzle.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, id)).limit(1);
        current();
        check();
        if (row?.status !== 'archived' && row?.status !== 'deleted')
          throwIpcError('PRECONDITION_FAILED', 'Task is no longer terminal');
      });
    }
    async function finishOne(id: string, status: 'deleted' | 'archived', check: Check) {
      check();
      if (status === 'deleted') {
        await sources.clearAttention(id, 'explicit');
        check();
        await sources.softDelete(id, check);
        check();
      }
      await compactSessionToolResults({ client: db, sessionId: id, drainWrites: sources.drainHistories, assertCurrent: check });
      check();
      await waitForPrepStop(id, check);
      const checkout = checkouts.get(id)?.checkout;
      if (checkout && requested.delete(id)) {
        try { if (!await checkout.reclaim()) recycleFailed(id, check); }
        catch { recycleFailed(id, check); }
      }
    }
    const lifecycle: SessionRecordLifecycle = {
      titleWritten: id => sources.markManuallyRenamed(id),
      linkedCleanup: () => async (id, check) => {
        await check();
        write();
        await sources.closeRuntime(id);
        await check();
        write();
        await sources.orca.endTeam(id, write);
      },
      recycle, closeShared,
      statusChanged(row, status, _preserve, check) {
        check();
        if (status === 'active') effects.activated(row, check);
      },
      async finish(id, status, summarize, children, check) {
        check();
        if (summarize) sources.pinned(id);
        if (status !== 'archived' && status !== 'deleted') return;
        await finishOne(id, status, check);
        for (const child of children ?? []) {
          await withSendToSessionLock(child.sessionId, async () => {
            check();
            const [row] = await db.drizzle.select({ status: sessions.status, parent: sessions.parentSessionId })
              .from(sessions).where(eq(sessions.id, child.sessionId)).limit(1);
            check();
            if (row?.status !== 'deleted' || row.parent !== id) return;
            cleanupSessionRuntimeForTerminalStatus(child.sessionId, 'deleted');
            await closeShared(child.sessionId, check);
            check();
            const captured = checkouts.get(child.sessionId);
            if (captured) await recycle(child.sessionId, captured.resources, undefined, check);
            check();
            publishDeletedSideChat(child.sessionId, sources.publish);
            await finishOne(child.sessionId, 'deleted', check);
          });
        }
      },
    };
    const binding = createSessionRecordExecutionRuntime({ ...effects, ...lifecycle, current: sources.current, busy: sources.busy })(channel, request);
    const patch = binding.records.patch;
    binding.records.patch = async (id, changes, options) => {
      if (changes.status !== 'archived' && changes.status !== 'deleted') return patch(id, changes, options);
      return withSendToSessionLock(id, async () => {
        const check = () => { write(); options.beforeWrite(); };
        check();
        const identities = new Map<string, PrepIdentity>();
        const parentRetained = await prepare(id, check, Boolean(options.preserveFiles), undefined, identities);
        const childRetained: RetainedEntry[] = [];
        if (changes.status === 'deleted') {
          const children = await db.drizzle.select({ id: sessions.id }).from(sessions)
            .where(and(eq(sessions.parentSessionId, id), eq(sessions.source, 'side-chat'), eq(sessions.sideChatPromoted, false)));
          for (const child of children) {
            const entry = await prepare(child.id, check, false, id, identities);
            if (entry) childRetained.push(entry);
          }
        }
        const retainedWorktree = parentRetained || childRetained.length > 0 ? {
          path: parentRetained?.path,
          extraPaths: childRetained.length > 0 ? childRetained.map(entry => entry.path) : undefined,
          verify: async () => {
            const writes: Array<() => Promise<void>> = [];
            if (parentRetained) writes.push(await parentRetained.verify());
            for (const entry of childRetained) writes.push(await entry.verify());
            for (const writeRetained of writes) await writeRetained();
          },
        } : undefined;
        check();
        const terminalCommitted = (_id: string, status: 'archived' | 'deleted', preserveFiles: boolean,
          deletedSideChats: ReadonlyArray<{ sessionId: string }>) => {
          if (status !== 'archived' && status !== 'deleted') return;
          const targets: string[] = [];
          if (!preserveFiles) targets.push(id);
          for (const child of deletedSideChats) targets.push(child.sessionId);
          for (const targetId of new Set(targets)) {
            const identity = identities.get(targetId);
            if (identity) stopDependencyPrep(targetId, identity);
          }
        };
        return patch(id, changes, { ...options, routeLockHeld: true, retainedWorktree, terminalCommitted });
      });
    };
    return binding;
  };
}
