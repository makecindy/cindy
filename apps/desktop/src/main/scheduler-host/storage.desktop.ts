import { AsyncLocalStorage } from 'node:async_hooks';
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
import { scheduleReplyOrigins } from './replyOrigin.desktop';
import { FeishuScheduleStorage } from './feishuScheduleStorage.js';
import type { SchedulerDrizzleDb } from './storage.js';

export * from './storage.js';

interface ScopedWriteContext {
  db: SchedulerDrizzleDb;
  assertCurrent: () => void;
}

const activeWriteContext = new AsyncLocalStorage<ScopedWriteContext>();
const storageDbGetters = new WeakMap<object, () => SchedulerDrizzleDb>();

function tryCaptureRecycleScope(db: SchedulerDrizzleDb): SessionRecycleScope | null {
  try {
    const scope = captureSessionRecycleScope();
    return scope.mediaDb === db ? scope : null;
  } catch {
    return null;
  }
}

function createWriteContext(
  scope: SessionRecycleScope,
  getDb: () => SchedulerDrizzleDb,
): ScopedWriteContext {
  const db = scope.mediaDb;
  return {
    db,
    assertCurrent: () => {
      assertSessionRecycleScopeCurrent(scope);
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

export class DrizzleScheduleStorage extends FeishuScheduleStorage {
  constructor(getDb: () => SchedulerDrizzleDb) {
    const guardedGetDb = (): SchedulerDrizzleDb => activeWriteContext.getStore()?.db ?? getDb();
    const assertWrite = (): void => {
      activeWriteContext.getStore()?.assertCurrent();
    };
    super(
      guardedGetDb,
      (...args) => broadcastSessionPatched(...args),
      withReplanRpcLimit,
      assertWrite,
      undefined,
      scheduleReplyOrigins,
    );
    storageDbGetters.set(this, getDb);
  }

  override async insert(...args: Parameters<FeishuScheduleStorage['insert']>) {
    const [schedule] = args;
    const getDb = storageDbGetters.get(this);
    const scope = getDb ? tryCaptureRecycleScope(getDb()) : null;
    if (!scope || !getDb) return super.insert(...args);
    const ctx = createWriteContext(scope, getDb);
    return activeWriteContext.run(ctx, async () => {
      if (
        schedule.status === 'active'
        && typeof schedule.targetSessionId === 'string'
        && schedule.targetSessionId.length > 0
      ) {
        return withAutomationBindingWorktreeLock(
          schedule.targetSessionId,
          scope,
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
    const getDb = storageDbGetters.get(this);
    const scope = getDb ? tryCaptureRecycleScope(getDb()) : null;
    if (!scope || !getDb) return super.update(...args);
    const ctx = createWriteContext(scope, getDb);
    return activeWriteContext.run(ctx, async () => {
      const previous = mayAffectTarget ? await this.get(id) : null;
      ctx.assertCurrent();
      const nextStatus = Object.hasOwn(patch, 'status') ? patch.status : previous?.status;
      const nextTarget = Object.hasOwn(patch, 'targetSessionId')
        ? patch.targetSessionId
        : previous?.targetSessionId;
      const activateTargetSessionId =
        mayAffectTarget
        && nextStatus === 'active'
        && typeof nextTarget === 'string'
        && nextTarget.length > 0
          ? nextTarget
          : null;
      const saved = activateTargetSessionId
        ? await withAutomationBindingWorktreeLock(
            activateTargetSessionId,
            scope,
            async () => {
              ctx.assertCurrent();
              return super.update(...args);
            },
          )
        : await super.update(...args);
      if (
        saved
        && previous?.status === 'active'
        && previous.targetSessionId
        && (saved.status !== 'active' || saved.targetSessionId !== previous.targetSessionId)
        && isSessionRecycleScopeCurrent(scope)
      ) {
        scheduleWorktreeRecycleAfterAutomationRelease(previous.targetSessionId, scope);
      }
      return saved;
    });
  }

  override async delete(...args: Parameters<FeishuScheduleStorage['delete']>) {
    const [id] = args;
    const getDb = storageDbGetters.get(this);
    const scope = getDb ? tryCaptureRecycleScope(getDb()) : null;
    if (!scope || !getDb) return super.delete(...args);
    const ctx = createWriteContext(scope, getDb);
    return activeWriteContext.run(ctx, async () => {
      const previous = await this.get(id);
      ctx.assertCurrent();
      await super.delete(...args);
      if (
        previous?.status === 'active'
        && previous.targetSessionId
        && isSessionRecycleScopeCurrent(scope)
      ) {
        scheduleWorktreeRecycleAfterAutomationRelease(previous.targetSessionId, scope);
      }
    });
  }
}
