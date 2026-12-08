import { withReplanRpcLimit } from '../localDb/client/rpcAdmission.js';
import { broadcastSessionPatched } from '../localDb/ipc/sessions.js';
import { scheduleReplyOrigins } from './replyOrigin.desktop';
import { FeishuScheduleStorage } from './feishuScheduleStorage.js';
import type { SchedulerDrizzleDb } from './storage.js';

export * from './storage.js';

export class DrizzleScheduleStorage extends FeishuScheduleStorage {
  constructor(getDb: () => SchedulerDrizzleDb) {
    super(getDb, (...args) => broadcastSessionPatched(...args), withReplanRpcLimit, undefined, undefined, scheduleReplyOrigins);
  }
}
