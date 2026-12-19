import type { HostIpcEntry } from '../hostIpcRegistry.js';

const NATIVE = { audience: ['local'], sender: 'trusted-app-renderer', contractVersion: 1 } as const;
const SESSION_ID = { type: 'string', nonBlank: true, maxLength: 128 } as const;

export const IM_BINDINGS_IPC: readonly HostIpcEntry[] = [
  {
    ...NATIVE,
    channel: 'binding:list-attached',
    access: 'read',
    params: [],
    result: { type: 'object', properties: { sessionIds: { type: 'array', items: { type: 'string' } } } },
  },
  {
    ...NATIVE,
    channel: 'binding:resolve-session',
    access: 'read',
    params: [SESSION_ID],
    result: { type: 'object', properties: {
      attached: { type: 'boolean' },
      identity: { type: 'object', nullable: true, properties: {
        'channel': { type: 'string' }, botContextId: { type: 'string' }, userId: { type: 'string' },
        scopeKey: { type: 'string', optional: true },
      } },
      displayName: { type: 'string', nullable: true },
    } },
  },
  {
    ...NATIVE,
    channel: 'binding:revoke',
    access: 'write',
    params: [SESSION_ID],
    result: { type: 'object', properties: {
      ok: { type: 'boolean', literal: true }, alreadyDetached: { type: 'boolean' },
    } },
  },
  {
    ...NATIVE,
    channel: 'botImConnection:set-feishu-reply-setting',
    access: 'write',
    params: [{ type: 'object', properties: {
      id: { type: 'string', nonBlank: true, maxLength: 12 },
      setting: { type: 'string', enum: ['progressCard', 'reactions', 'minimalProgressCard'] },
      enabled: { type: 'boolean' },
    } }],
    result: { type: 'object', properties: { enabled: { type: 'boolean' } } },
  },
];
