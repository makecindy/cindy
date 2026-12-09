import type { HostIpcEntry } from '../hostIpcRegistry.js';

const read = {
  contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer', access: 'read',
} as const;
const ids = (maxItems: number) => [{ type: 'array', items: { type: 'string', nonBlank: true }, maxItems }] as const;

export const SESSION_READS_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'local-db:sessions:get-many', params: ids(32), result: { type: 'array', items: { type: 'json' } } },
  { ...read, channel: 'local-db:sessions:interrupted-awaiting-answer', params: [],
    result: { type: 'array', items: { type: 'object', properties: {
      sessionId: { type: 'string' },
      askClientId: { type: 'string' },
    } } } },
  { ...read, channel: 'local-db:sessions:resolve-references', params: ids(200),
    result: { type: 'array', items: { type: 'object', properties: {
      sessionId: { type: 'string' },
      state: { type: 'string', enum: ['available', 'deleted', 'missing'] },
      status: { type: 'string', optional: true },
      title: { type: 'string', optional: true },
      agentKind: { type: 'string', optional: true },
      agentDeviceId: { type: 'string', nullable: true, optional: true },
    } } } },
  { ...read, channel: 'local-db:sessions:startup-auto-resume-summary', params: [],
    result: { type: 'object', properties: {
      mode: { type: 'string', enum: ['resumed', 'waiting-network', 'disabled', 'none'] },
      count: { type: 'number', integer: true },
    } } },
];
