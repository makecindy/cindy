import { currentDeviceOperation } from '../commands/remoteTaskCommandsCore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { withReplanRpcLimit } from '../localDb/client/rpcAdmission.js';
import { hasModelGroup } from '../model-groups/store.js';
import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import { scheduleReplyOrigins } from './replyOrigin.desktop';
import { FeishuScheduleStorage } from './feishuScheduleStorage.js';
import type { SchedulerDrizzleDb } from './storage.js';

export * from './storage.js';

export class DrizzleScheduleStorage extends FeishuScheduleStorage {
  constructor(getDb: () => SchedulerDrizzleDb, groupExists = (groupId: string) => hasModelGroup(groupId)) {
    const getOperationDb = () => {
      const db = getDb();
      const check = currentDeviceOperation();
      if (!check) return db;
      const owner = getCurrentDbClientSnapshot();
      if (!owner || owner.client.drizzle !== db) throw new Error('MIGRATION_OWNER_CHANGED');
      return drizzleForWrite(owner.client, () => {
        check();
        if (getCurrentDbClientSnapshot() !== owner) throw new Error('MIGRATION_OWNER_CHANGED');
      });
    };
    super(getOperationDb, (...args) => broadcastSessionPatched(...args), withReplanRpcLimit,
      () => currentDeviceOperation()?.(), undefined, scheduleReplyOrigins, groupExists);
  }
}
