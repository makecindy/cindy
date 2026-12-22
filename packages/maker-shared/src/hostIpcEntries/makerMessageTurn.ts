import type { HostIpcEntry } from '../hostIpcRegistry.js';

const id = { type: 'string', nonBlank: true, maxLength: 256 } as const;
const messageId = { type: 'string', nonBlank: true } as const;

export const MAKER_MESSAGE_TURN_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'maker:message:delete', audience: ['local'], contractVersion: 1, access: 'write',
    sender: 'trusted-app-renderer', params: [messageId, messageId],
    result: { type: 'object', properties: { sessionId: messageId, clientId: messageId, clientIds: { type: 'array', items: messageId } } },
  },
  {
    channel: 'maker:turn-change-sets:get', audience: ['local'], contractVersion: 1, access: 'read',
    sender: 'trusted-app-renderer', params: [id, { type: 'array', items: id, maxItems: 16 }],
    result: { type: 'array', items: { type: 'json' }, maxItems: 16 },
  },
];
