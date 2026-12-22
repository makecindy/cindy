import type { HostIpcEntry } from '../hostIpcRegistry.js';

const slot = { type: 'string', maxLength: 128 } as const;
const owner = {
  type: 'object',
  optional: true,
  properties: {
    dataOwnerId: { type: 'string', nullable: true, maxLength: 512 },
    ownerGeneration: { type: 'number' },
  },
} as const;

export const BUILTIN_API_KEY_IPC = [
  {
    channel: 'builtin-api-key-has',
    contractVersion: 1,
    audience: ['local'],
    sender: 'trusted-app-renderer',
    access: 'read',
    params: [slot],
    result: { type: 'boolean' },
  },
  {
    channel: 'builtin-api-key-remove',
    contractVersion: 1,
    access: 'write',
    audience: ['local'],
    sender: 'trusted-app-renderer',
    params: [slot, owner],
    result: { type: 'void' },
  },
  {
    channel: 'builtin-api-key-store',
    contractVersion: 1,
    access: 'write',
    audience: ['local'],
    sender: 'trusted-app-renderer',
    params: [slot, { type: 'string', maxLength: 1024 }],
    result: { type: 'void' },
  },
] as const satisfies readonly HostIpcEntry[];
