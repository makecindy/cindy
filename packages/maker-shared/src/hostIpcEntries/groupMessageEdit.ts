import type { HostIpcEntry } from '../hostIpcRegistry.js';
import { BOT_GROUP_EDIT_TEXT_MAX_CHARS } from '../botGroupMessageEdit.js';

export const GROUP_MESSAGE_EDIT_IPC: readonly HostIpcEntry[] = [{
  channel: 'maker:chat-server:editMessage', contractVersion: 1, audience: ['local'],
  access: 'write', sender: 'trusted-app-renderer',
  params: [{ type: 'object', properties: {
    groupId: { type: 'string', maxLength: 36 }, messageId: { type: 'string', maxLength: 36 },
    text: { type: 'string', maxLength: BOT_GROUP_EDIT_TEXT_MAX_CHARS },
    expectedRevision: { type: 'number', integer: true }, clientId: { type: 'string', maxLength: 160 },
    rerunIfActive: { type: 'boolean', optional: true },
  } }],
  result: { type: 'oneOf', variants: [
    { type: 'object', properties: {
      ok: { type: 'boolean', literal: true }, revision: { type: 'number', integer: true },
      unchanged: { type: 'boolean', optional: true },
      rerun: { type: 'string', enum: ['restarted', 'stop_timeout', 'blocked_by_plan', 'failed', 'skipped'], optional: true },
    } },
    { type: 'object', properties: {
      ok: { type: 'boolean', literal: false }, errorCode: { type: 'string' },
      latestText: { type: 'string', optional: true }, latestRevision: { type: 'number', integer: true, optional: true },
      latestDeleted: { type: 'boolean', optional: true },
    } },
  ] },
}];
