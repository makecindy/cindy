import type { HostIpcEntry } from '../hostIpcRegistry.js';

const boolean = { type: 'boolean' } as const;
const write = {
  audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer',
} as const;

const step = { type: 'string', enum: ['drain', 'apply', 'finish', 'batch', 'ack'] } as const;
const ticket = { type: 'string', maxLength: 64 } as const;
const preference = {
  ...write,
  params: [{ type: 'object', properties: {
    step, ticket, enabled: boolean, reporting: boolean,
  } }],
  result: { type: 'object', properties: {
    step, ticket, enabled: boolean, customized: boolean, consent: boolean, batch: boolean,
  } },
} as const;

export const ANALYTICS_PREFERENCES_IPC = [
  { ...preference, channel: 'analytics:settings-reset-enabled' },
  { ...preference, channel: 'analytics:settings-set-enabled' },
] as const satisfies readonly HostIpcEntry[];
