import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const text = { type: 'string', nonBlank: true } as const;
const id = { ...text, maxLength: 128 } as const;
const flag = { type: 'boolean' } as const;
const session = { type: 'json' } as const;

export const COMPANION_PROFILE_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'local-db:bots:create', access: 'write', params: [{ type: 'json' }], result: { type: 'json' } },
  {
    ...local, channel: 'local-db:bots:create-canonical-session', access: 'write',
    params: [{ type: 'object', properties: {
      botId: id, expectedCanonicalSessionId: { ...id, nullable: true },
      expectedProfileVersion: { type: 'number', integer: true },
      recoverMissingOnly: { ...flag, optional: true },
    } }],
    result: { type: 'object', properties: { created: flag, canonicalSessionId: id, session } },
  },
  {
    ...local, channel: 'local-db:bots:history', access: 'read', params: [id],
    result: { type: 'array', items: session },
  },
  { ...local, channel: 'local-db:bots:owns-project', access: 'read', params: [text], result: flag },
  {
    ...local, channel: 'local-db:bots:project-repository', access: 'write',
    readWhenFalseAt: 1, params: [text, flag],
    result: { type: 'string', enum: ['ready', 'needs-identity', 'not-ready', 'unavailable', 'failed'] },
  },
  {
    ...local, channel: 'local-db:bots:retry-invitation', access: 'write', params: [id], result: { type: 'void' },
  },
  {
    ...local, channel: 'local-db:bots:search-history', access: 'read',
    params: [{ type: 'object', properties: {
      botId: id, query: { ...text, maxLength: 500 }, limit: { type: 'json', optional: true },
    } }],
    result: { type: 'object', properties: {
      query: { type: 'string' }, querySyntaxVersion: { type: 'number', optional: true },
      results: { type: 'array', items: { type: 'json' } }, vectorUsed: flag,
      vectorSkipReason: { type: 'string', nullable: true }, poolCapped: flag,
    } },
  },
];
