import { withReplanRpcLimit } from '../localDb/client/rpcAdmission.js';
import {
  broadcastSessionPatched,
  captureSessionRecycleScope,
  scheduleWorktreeRecycleAfterAutomationRelease,
  withAutomationBindingWorktreeLock,
  type SessionRecycleScope,
} from '../localDb/ipc/sessions.js';
import { scheduleReplyOrigins } from './replyOrigin.desktop';
import { FeishuScheduleStorage } from './feishuScheduleStorage.js';
import type { SchedulerDrizzleDb } from './storage.js';

export * from './storage.js';

function tryCaptureRecycleScope(db: SchedulerDrizzleDb): SessionRecycleScope | null {
  try {
    const scope = captureSessionRecycleScope();
    return scope.mediaDb === db ? scope : null;
  } catch {
    return null;
  }
}

const storageDbGetters = new WeakMap<object, () => SchedulerDrizzleDb>();

export class DrizzleScheduleStorage extends FeishuScheduleStorage {
  constructor(getDb: () => SchedulerDrizzleDb) {
    super(getDb, (...args) => broadcastSessionPatched(...args), withReplanRpcLimit, undefined, undefined, scheduleReplyOrigins);
    storageDbGetters.set(this, getDb);
  }

  override async insert(...args: Parameters<FeishuScheduleStorage['insert']>) {
    const [schedule] = args;
    const getDb = storageDbGetters.get(this);
    const scope =
      schedule.status === 'active'
      && typeof schedule.targetSessionId === 'string'
      && schedule.targetSessionId.length > 0
      && getDb
        ? tryCaptureRecycleScope(getDb())
        : null;
    if (scope && schedule.targetSessionId) {
      return withAutomationBindingWorktreeLock(
        schedule.targetSessionId,
        scope,
        () => super.insert(...args),
      );
    }
    return super.insert(...args);
  }

  override async update(...args: Parameters<FeishuScheduleStorage['update']>) {
    const [id, patch] = args;
    const mayAffectTarget =
      Object.hasOwn(patch, 'status') || Object.hasOwn(patch, 'targetSessionId');
    const getDb = storageDbGetters.get(this);
    const scope = mayAffectTarget && getDb ? tryCaptureRecycleScope(getDb()) : null;
    const previous = scope ? await this.get(id) : null;
    const nextStatus = Object.hasOwn(patch, 'status') ? patch.status : previous?.status;
    const nextTarget = Object.hasOwn(patch, 'targetSessionId')
      ? patch.targetSessionId
      : previous?.targetSessionId;
    const activateTargetSessionId =
      scope && nextStatus === 'active' && typeof nextTarget === 'string' && nextTarget.length > 0
        ? nextTarget
        : null;
    const saved = activateTargetSessionId && scope
      ? await withAutomationBindingWorktreeLock(
          activateTargetSessionId,
          scope,
          () => super.update(...args),
        )
      : await super.update(...args);
    if (
      scope
      && saved
      && previous?.status === 'active'
      && previous.targetSessionId
      && (saved.status !== 'active' || saved.targetSessionId !== previous.targetSessionId)
    ) {
      scheduleWorktreeRecycleAfterAutomationRelease(previous.targetSessionId, scope);
    }
    return saved;
  }

  override async delete(...args: Parameters<FeishuScheduleStorage['delete']>) {
    const [id] = args;
    const getDb = storageDbGetters.get(this);
    const scope = getDb ? tryCaptureRecycleScope(getDb()) : null;
    const previous = scope ? await this.get(id) : null;
    await super.delete(...args);
    if (scope && previous?.status === 'active' && previous.targetSessionId) {
      scheduleWorktreeRecycleAfterAutomationRelease(previous.targetSessionId, scope);
    }
  }
}
