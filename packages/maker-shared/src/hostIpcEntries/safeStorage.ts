import type { HostIpcEntry } from '../hostIpcRegistry.js';

const ticket = { type: 'string', maxLength: 36 } as const;
const intent = {
  audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer',
  params: [{ type: 'object', properties: {
    key: { type: 'string', maxLength: 255 }, profile: { type: 'string', maxLength: 64 }, ticket,
  } }],
  result: { type: 'object', properties: { ticket, granted: { type: 'boolean' } } },
} as const;
export const SAFE_STORAGE_IPC = [
  { ...intent, channel: 'safe-storage-remove' },
  { ...intent, channel: 'safe-storage-store' },
] as const satisfies readonly HostIpcEntry[];
