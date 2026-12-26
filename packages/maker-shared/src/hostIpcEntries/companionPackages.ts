import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = { contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer' } as const;
const text = { type: 'string', nonBlank: true } as const;
const result = { type: 'json' } as const;

export const COMPANION_PACKAGES_IPC: readonly HostIpcEntry[] = [
  { ...local, channel: 'companion-packages:invite', access: 'write', params: [{ type: 'object', properties: {
    packageId: { ...text, maxLength: 128 }, packageVersion: { ...text, maxLength: 64 }, packageHash: { ...text, maxLength: 64 },
    locale: { ...text, maxLength: 64, optional: true },
  } }], result },
  { ...local, channel: 'companion-packages:list', access: 'read', params: [], result: { type: 'array', items: result } },
  { ...local, channel: 'companion-packages:status', access: 'read', params: [{ ...text, maxLength: 100 }], result },
];
