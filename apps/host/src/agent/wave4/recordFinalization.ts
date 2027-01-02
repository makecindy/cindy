import { and, eq, or } from 'drizzle-orm';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { compactSessionToolResults } from '../../../../desktop/src/main/localDb/toolResultCompactionCore.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { readSessionWorktreeResources } from '../../../../desktop/src/main/localDb/ipc/sessionWorkingDirMove.js';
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
const log = createLogger('host-record-finalization');

export interface RecordFinalizationSources extends RecordEffectSources, Pick<SessionRecordRuntimePorts, 'current' | 'busy'> {
  worktrees: Pick<ReturnType<typeof createHostWorktreeLifecycle>, 'captureRecordRecycle'>;
  orca: Pick<ReturnType<typeof createHostOrca>, 'endTeam'>;
  shared: Pick<Awaited<ReturnType<typeof startHostSharedTasks>>, 'withSessionDeletion'> & {
    assertClosable?(id: string, check: Check): Promise<void>;
  };
  markManuallyRenamed(id: string): void;
  closeRuntime(id: string, options?: { stopSideChat: Check }): Promise<unknown>;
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
    function write() {
      binding.caller.assertAuthorized(channel);
      if (sources.current()?.holdGeneration !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Record writer changed');
      lease.assertCurrent();
    }
    async function prepare(id: string, check: Check, closingParentId?: string) {
      check();
      await sources.shared.assertClosable?.(id, check);
      check();
      const resources = await readSessionWorktreeResources(db.drizzle, id);
      check();
      let stopped: ReturnType<typeof recycler.assertCanStop> | undefined;
      if (closingParentId !== undefined && sources.busy(id)) {
        const [linked] = await db.drizzle.select({ id: sessions.id }).from(sessions).where(and(
          eq(sessions.id, id), eq(sessions.parentSessionId, closingParentId), eq(sessions.source, 'side-chat'),
          eq(sessions.sideChatPromoted, true), or(eq(sessions.status, 'active'), eq(sessions.sideChatClosePending, true)),
        )).limit(1);
        check();
        if (linked) {
          stopped = recycler.assertCanStop(id, resources);
          await sources.closeRuntime(id, { stopSideChat: check });
        }
        check();
      }
      const checkout = recycler.prepare(id, resources, check, stopped);
      checkouts.set(id, { resources, checkout });
    }
    function recycleFailed(id: string, check: Check) {
      check();
      log.warn('committed task worktree needs reconciliation', { sessionId: id });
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
    async function finishRemoved(tasks: ReadonlyArray<{ id: string; status: string }>, recycleWorktrees: boolean, guard: Check) {
      const check = () => { write(); guard(); };
      for (const { id, status } of tasks) {
        if (status !== 'deleted' && status !== 'archived') continue;
        try {
          await withSendToSessionLock(id, async () => {
            await closeShared(id, check);
            if (status !== 'deleted') return;
            try {
              await prepare(id, check);
              await recycle(id, checkouts.get(id)!.resources, recycleWorktrees ? undefined : 'keep', check);
            } catch { recycleFailed(id, check); }
            await finishOne(id, 'deleted', check);
          });
        } catch (error) {
          check();
          log.warn('removed companion task cleanup pending', { sessionId: id, error: String(error) });
        }
      }
    }
    const binding = createSessionRecordExecutionRuntime({ ...effects, ...lifecycle, current: sources.current, busy: sources.busy })(channel, request);
    const patch = binding.records.patch;
    binding.records.patch = async (id, changes, options) => {
      if (changes.status !== 'archived' && changes.status !== 'deleted') return patch(id, changes, options);
      return withSendToSessionLock(id, async () => {
        const check = () => { write(); options.beforeWrite(); };
        check();
        const { status, archiveSideChatParentId: parentId, ...rest } = changes;
        const closing = status === 'archived' && typeof parentId === 'string' && Object.keys(rest).length === 0;
        await prepare(id, check, closing ? parentId : undefined);
        if (changes.status === 'deleted') {
          const children = await db.drizzle.select({ id: sessions.id }).from(sessions)
            .where(and(eq(sessions.parentSessionId, id), eq(sessions.source, 'side-chat'), eq(sessions.sideChatPromoted, false)));
          for (const child of children) await prepare(child.id, check);
        }
        check();
        return patch(id, changes, { ...options, routeLockHeld: true });
      });
    };
    return Object.assign(binding, { finishRemoved });
  };
}
