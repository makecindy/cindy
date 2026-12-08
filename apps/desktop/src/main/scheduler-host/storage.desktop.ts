import { AsyncLocalStorage } from 'node:async_hooks';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import {
  getCurrentDbClientSnapshot,
  isDbClientNotReadyError,
  type CurrentDbClientSnapshot,
} from '../localDb/client/current.js';
import { withReplanRpcLimit } from '../localDb/client/rpcAdmission.js';
import {
  assertSessionRecycleScopeCurrent,
  broadcastSessionPatched,
  captureSessionRecycleScope,
  isSessionRecycleScopeCurrent,
  scheduleWorktreeRecycleAfterAutomationRelease,
  withAutomationBindingWorktreeLock,
  type SessionRecycleScope,
} from '../localDb/ipc/sessions.js';
import {
  hasActiveScheduleReplyOrigin,
  type ScheduleReplyOriginPersistence,
} from './replyOrigin.js';
import { scheduleReplyOrigins } from './replyOrigin.desktop';
import { FeishuScheduleStorage } from './feishuScheduleStorage.js';
import type { SchedulerDrizzleDb } from './storage.js';

export * from './storage.js';

interface ScopedWriteContext {
  db: SchedulerDrizzleDb;
  recycleScope: SessionRecycleScope | null;
  canAccessAccountSidecars: boolean;
  assertCurrent: () => void;
}

type RecycleScopeLookup =
  | { status: 'matched'; scope: SessionRecycleScope }
  | { status: 'uninitialized' }
  | { status: 'mismatched' };

const activeWriteContext = new AsyncLocalStorage<ScopedWriteContext>();
const storageDbGetters = new WeakMap<object, () => SchedulerDrizzleDb>();

function inspectRecycleScope(db: SchedulerDrizzleDb): RecycleScopeLookup {
  try {
    const scope = captureSessionRecycleScope();
    return scope.mediaDb === db ? { status: 'matched', scope } : { status: 'mismatched' };
  } catch (error) {
    if (isDbClientNotReadyError(error)) {
      return { status: 'uninitialized' };
    }
    throw error;
  }
}

function captureWriteContext(getDb: () => SchedulerDrizzleDb): ScopedWriteContext {
  if (isAppSessionBoundaryPending()) {
    throw new Error('[PRECONDITION_FAILED] Account switch in progress; automation update cancelled');
  }
  const db = getDb();
  const dbSnapshot: CurrentDbClientSnapshot | null = getCurrentDbClientSnapshot();
  const ownerScopeKey = activeOwnerScopeKey();
  const scopeLookup = inspectRecycleScope(db);
  const ownedLiveScope =
    scopeLookup.status === 'matched'
    && dbSnapshot !== null
    && dbSnapshot.client.drizzle === db
      ? scopeLookup.scope
      : null;
  return {
    db,
    recycleScope: ownedLiveScope,
    canAccessAccountSidecars: ownedLiveScope !== null,
    assertCurrent: () => {
      if (isAppSessionBoundaryPending()) {
        throw new Error('[PRECONDITION_FAILED] Account changed; automation update cancelled');
      }
      if (ownedLiveScope) {
        assertSessionRecycleScopeCurrent(ownedLiveScope);
      }
      if (dbSnapshot !== getCurrentDbClientSnapshot()) {
        throw new Error('[PRECONDITION_FAILED] Account changed; automation update cancelled');
      }
      if (activeOwnerScopeKey() !== ownerScopeKey) {
        throw new Error('[PRECONDITION_FAILED] Account changed; automation update cancelled');
      }
      let currentDb: SchedulerDrizzleDb;
      try {
        currentDb = getDb();
      } catch {
        throw new Error('[PRECONDITION_FAILED] Account changed; automation update cancelled');
      }
      if (currentDb !== db) {
        throw new Error('[PRECONDITION_FAILED] Account changed; automation update cancelled');
      }
    },
  };
}

function requireActiveWriteContext(): ScopedWriteContext {
  const ctx = activeWriteContext.getStore();
  if (!ctx) {
    throw new Error('[PRECONDITION_FAILED] Schedule write outside active write context');
  }
  return ctx;
}

function runScopedWrite<T>(
  storage: DrizzleScheduleStorage,
  work: (ctx: ScopedWriteContext) => Promise<T>,
): Promise<T> {
  const getDb = storageDbGetters.get(storage);
  if (!getDb) {
    throw new Error('[PRECONDITION_FAILED] Schedule storage database getter unavailable');
  }
  const ctx = captureWriteContext(getDb);
  return activeWriteContext.run(ctx, () => {
    ctx.assertCurrent();
    return work(ctx);
  });
}

export class DrizzleScheduleStorage extends FeishuScheduleStorage {
  constructor(getDb: () => SchedulerDrizzleDb) {
    const guardedGetDb = (): SchedulerDrizzleDb => activeWriteContext.getStore()?.db ?? getDb();
    const assertWrite = (): void => {
      requireActiveWriteContext().assertCurrent();
    };
    const canAccessAccountSidecars = (): boolean =>
      Boolean(activeWriteContext.getStore()?.canAccessAccountSidecars);
    const guardedReplyOrigins: ScheduleReplyOriginPersistence = {
      async prepare(id, targetSessionId, targetExplicit, assertReplyWrite) {
        const ctx = requireActiveWriteContext();
        ctx.assertCurrent();
        assertReplyWrite?.();
        if (!ctx.canAccessAccountSidecars) {
          if (hasActiveScheduleReplyOrigin()) {
            throw new Error('[PRECONDITION_FAILED] Account mismatch; reply-origin write rejected');
          }
          return async () => {};
        }
        return scheduleReplyOrigins.prepare(id, targetSessionId, targetExplicit, () => {
          ctx.assertCurrent();
          assertReplyWrite?.();
        });
      },
    };
    super(
      guardedGetDb,
      (...args) => broadcastSessionPatched(...args),
      withReplanRpcLimit,
      assertWrite,
      undefined,
      guardedReplyOrigins,
      canAccessAccountSidecars,
    );
    storageDbGetters.set(this, getDb);
  }

  override async insert(...args: Parameters<FeishuScheduleStorage['insert']>) {
    const [schedule] = args;
    return runScopedWrite(this, async (ctx) => {
      if (
        ctx.recycleScope
        && schedule.status === 'active'
        && typeof schedule.targetSessionId === 'string'
        && schedule.targetSessionId.length > 0
      ) {
        return withAutomationBindingWorktreeLock(
          schedule.targetSessionId,
          ctx.recycleScope,
          async () => {
            ctx.assertCurrent();
            return super.insert(...args);
          },
        );
      }
      ctx.assertCurrent();
      return super.insert(...args);
    });
  }

  override async update(...args: Parameters<FeishuScheduleStorage['update']>) {
    const [id, patch] = args;
    const mayAffectTarget =
      Object.hasOwn(patch, 'status') || Object.hasOwn(patch, 'targetSessionId');
    return runScopedWrite(this, async (ctx) => {
      const previous = ctx.recycleScope && mayAffectTarget ? await this.get(id) : null;
      ctx.assertCurrent();
      const nextStatus = Object.hasOwn(patch, 'status') ? patch.status : previous?.status;
      const nextTarget = Object.hasOwn(patch, 'targetSessionId')
        ? patch.targetSessionId
        : previous?.targetSessionId;
      const activateTargetSessionId =
        ctx.recycleScope
        && mayAffectTarget
        && nextStatus === 'active'
        && typeof nextTarget === 'string'
        && nextTarget.length > 0
          ? nextTarget
          : null;
      const saved = activateTargetSessionId && ctx.recycleScope
        ? await withAutomationBindingWorktreeLock(
            activateTargetSessionId,
            ctx.recycleScope,
            async () => {
              ctx.assertCurrent();
              return super.update(...args);
            },
          )
        : await super.update(...args);
      if (
        ctx.recycleScope
        && saved
        && previous?.status === 'active'
        && previous.targetSessionId
        && (saved.status !== 'active' || saved.targetSessionId !== previous.targetSessionId)
        && isSessionRecycleScopeCurrent(ctx.recycleScope)
      ) {
        scheduleWorktreeRecycleAfterAutomationRelease(previous.targetSessionId, ctx.recycleScope);
      }
      return saved;
    });
  }

  override async delete(...args: Parameters<FeishuScheduleStorage['delete']>) {
    const [id] = args;
    return runScopedWrite(this, async (ctx) => {
      const previous = ctx.recycleScope ? await this.get(id) : null;
      ctx.assertCurrent();
      await super.delete(...args);
      if (
        ctx.recycleScope
        && previous?.status === 'active'
        && previous.targetSessionId
        && isSessionRecycleScopeCurrent(ctx.recycleScope)
      ) {
        scheduleWorktreeRecycleAfterAutomationRelease(previous.targetSessionId, ctx.recycleScope);
      }
    });
  }

  override async insertRun(...args: Parameters<FeishuScheduleStorage['insertRun']>) {
    return runScopedWrite(this, () => super.insertRun(...args));
  }

  override async updateRun(...args: Parameters<FeishuScheduleStorage['updateRun']>) {
    return runScopedWrite(this, () => super.updateRun(...args));
  }

  override async deleteRun(...args: Parameters<FeishuScheduleStorage['deleteRun']>) {
    return runScopedWrite(this, () => super.deleteRun(...args));
  }

  override async claimDueFire(...args: Parameters<FeishuScheduleStorage['claimDueFire']>) {
    return runScopedWrite(this, () => super.claimDueFire(...args));
  }

  override async claimInterruptedRun(...args: Parameters<FeishuScheduleStorage['claimInterruptedRun']>) {
    return runScopedWrite(this, () => super.claimInterruptedRun(...args));
  }

  override async deleteOrphanRuns(...args: Parameters<FeishuScheduleStorage['deleteOrphanRuns']>) {
    return runScopedWrite(this, () => super.deleteOrphanRuns(...args));
  }

  override async markRunningAsInterrupted(...args: Parameters<FeishuScheduleStorage['markRunningAsInterrupted']>) {
    return runScopedWrite(this, () => super.markRunningAsInterrupted(...args));
  }

  override async touchRunHeartbeats(...args: Parameters<FeishuScheduleStorage['touchRunHeartbeats']>) {
    return runScopedWrite(this, () => super.touchRunHeartbeats(...args));
  }

  override async markRunRead(...args: Parameters<FeishuScheduleStorage['markRunRead']>) {
    return runScopedWrite(this, () => super.markRunRead(...args));
  }

  override async markAllUnreadRuns(...args: Parameters<FeishuScheduleStorage['markAllUnreadRuns']>) {
    return runScopedWrite(this, () => super.markAllUnreadRuns(...args));
  }

  override async markAllRunsRead(...args: Parameters<FeishuScheduleStorage['markAllRunsRead']>) {
    return runScopedWrite(this, () => super.markAllRunsRead(...args));
  }
}
