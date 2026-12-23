import type { HostIpcEntry } from '../hostIpcRegistry.js';

const local = {
  contractVersion: 1, audience: ['local'], nativeOnly: true, sender: 'trusted-app-renderer',
  documentScope: 'connection', access: 'write', awaitsAcceptedWork: true,
} as const;
const id = { type: 'string', nonBlank: true, maxLength: 128 } as const;
const size = { type: 'number', integer: true, min: 1, max: 1000 } as const;
const generation = { type: 'number', integer: true, min: 1 } as const;
const tmuxRetain = { type: 'boolean', optional: true } as const;
const target = { type: 'object', properties: {
  deviceId: { ...id, maxLength: 256 }, name: { type: 'string', maxLength: 256 },
} } as const;
const event = { ...local, result: { type: 'void' } } as const;

export const DEVICE_TERMINAL_IPC = [
  { ...local, channel: 'device-terminal:open', params: [target], result: id },
  { ...event, ipcKind: 'event', channel: 'device-terminal:resize', params: [generation, id, size, size] },
  { ...local, channel: 'device-terminal:start', params: [id, generation, size, size, tmuxRetain], result: id },
  { ...local, channel: 'device-terminal:stop', params: [id, generation], result: { type: 'void' } },
  { ...event, ipcKind: 'event', channel: 'device-terminal:write', params: [generation, id, { type: 'string', maxLength: 1048576 }] },
] as const satisfies readonly HostIpcEntry[];
