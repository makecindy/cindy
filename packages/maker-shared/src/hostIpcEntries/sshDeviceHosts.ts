import type { HostIpcEntry } from '../hostIpcRegistry.js';

const text = { type: 'string' } as const;
const nullable = { ...text, nullable: true } as const;

export const sshDeviceHostsEntry = {
  channel: 'ssh-device-hosts:request', contractVersion: 1, audience: ['local'], sender: 'trusted-app-renderer',
  nativeOnly: true, documentScope: 'connection', access: 'write', awaitsAcceptedWork: true,
  params: [{ type: 'oneOf', variants: [
    { type: 'object', properties: { operation: { ...text, enum: ['read'] } } },
    { type: 'object', properties: { operation: { ...text, enum: ['restore'] }, deviceId: { ...text, nonBlank: true, maxLength: 128 } } },
  ] }],
  result: { type: 'array', items: { type: 'object', properties: {
    deviceId: text, alias: nullable, hostId: nullable,
    state: { ...text, enum: ['ready', 'pending', 'unavailable', 'user-deleted', 'needs-update', 'control-off', 'error'] },
    reason: { ...nullable, enum: ['off', 'blocked', 'revoked', 'removed'] },
    blocked: { ...nullable, enum: ['SSHD_UNREACHABLE', 'REMOTE_LOGIN_OFF', 'AUTHORIZED_KEYS_UNSUPPORTED', 'PLATFORM_UNSUPPORTED', 'UNKNOWN'] },
  } } },
} as const satisfies HostIpcEntry;
