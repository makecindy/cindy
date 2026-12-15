import { createLocalDbRecordsBindings, LOCAL_DB_RECORDS_RESULT_FIELDS } from '../ipc-bindings/local-db-records.js';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from '../agent/session-move.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const localDbRecordsAssembly: HostFamilyAssembly = {
  family: 'local-db-records',
  nativeOwnerPushChannels: [{ channel: RECENT_WORKDIRS_CHANGED_CHANNEL, stampedOnly: true }],
  resultFields: LOCAL_DB_RECORDS_RESULT_FIELDS,
  bind: ctx => createLocalDbRecordsBindings(ctx.localDbAdmission, ctx.publish),
  replyChannels: ['local-db:messages:updateAgentMeta', 'local-db:recent-workdirs:remove'],
  replyScope: () => captureReplyIdentity(),
};
